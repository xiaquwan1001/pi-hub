#!/usr/bin/env node
/**
 * 跨端行为夹具 web 侧 runner（A8）：读真源 `plans/cross-platform/fixtures/intents/*.json`，
 * 逐条喂给 `pi-hub-web` 的真实纯函数（model-view.js / fold-memory.js / workspaces.js /
 * model-indicator.js / model-queue.js / model-attachments.js / selection-model.js）并比对 `expected`。
 *
 * 口径：
 *   - 按文件名（去掉 .json）= 域，映射见下方 DISPATCH；条目字段 `{id, input, expected}`，
 *     可选 `sides`（默认两端）；`sides` 不含 `web` 的条目本端**显式 skip**（如 android 独有的
 *     `collapseRunLanding`），不冒充通过。
 *   - 计数行格式：`PARITY-WEB cases=<本端适用数> pass=<通过> fail=<失败> skip=<单端他家数>`；
 *     parity-check 靠这行与安卓 runner 对账。
 *   - 退出码：0=本端适用夹具全过 · 1=有失败/夹具非法
 * 阶段 2（dual-client-align-r2 g0 2026-12-20）：B-10..B-35 夹具已从 pending/ 晋升到顶层 `fixtures/intents/*.json`
 * （真源）；user-todo-20261221-r3（spec-sync 2026-12-21）新增 B-36 `attach-plan.json`（7 条），client-pi-config-r1 新增
 * B-38 `pi-config.json`（8 条；B-37 `share-card.json` 补 intent 字段），并扩到 29 意图（B-10..B-38）。
 * `--check-pending` 改作 post-promotion 阴控校验：`pending/bad-samples.json` 形状/29 意图覆盖 + 与活跃
 * 真源 id 不撞号 + 每条 B-10..B-38 意图在活跃真源里至少 1 条正样本；`--check-pending --selftest` 为阴控。
 * 用法：node pi-hub-server/test/web-parity-fixtures.mjs [--fixtures-dir <dir>] [--root <suite 根>] [--check-pending [--selftest]]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// client-audit 04 E4/E7/E8/E9 协议客户端纯函数（专用单测 web-protocol-client.mjs；此处登记 A20 同名成对覆盖）。
import {
  capabilitiesOf,
  clearIdempotencyAttempt,
  negotiateProtocol,
  parseRetryAfterHeaderMs,
  planGlobalLiveSync,
  resolveIdempotencyAttempt,
  retryAfterSeconds,
} from "../../pi-hub-web/protocol-client.js";
import {
  collapseRunVisibility,
  displayPathLabel,
  generatingLabel,
  guessHome,
  jumpControlsVisibility,
  jumpDirectionAfter,
  menuPlacement,
  mergeNewestPage,
  messageMenuActions,
  speechText,
  touchTargetMin,
  userBubbleCollapsed,
  viewportInExpandedProcessMiddle,
} from "../../pi-hub-web/model-view.js";
import { resolveFoldOpen } from "../../pi-hub-web/fold-memory.js";
import {
  mergeWorkspaces,
  normalizeWorkspacePath,
  sortWorkspaceGroups,
  workspacePreviewLimit,
  workspaceTier,
} from "../../pi-hub-web/workspaces.js";
import { groupIndicator, workspaceGroupTabIndicator } from "../../pi-hub-web/model-indicator.js";
import {
  abortPlan,
  applyQueueSnapshot,
  dequeuePlan,
  dragPlan,
  movePlan,
  queueItemsOf,
  queueMoveRequestBody,
  queueSupportsReorder,
  queueWithRows,
  reconcileQueuedAttachments,
  removedQueueTexts,
  sourceBadgeOf,
  stripQueuedAttachments,
  toggleKindPlan,
  toggleKindTarget,
} from "../../pi-hub-web/model-queue.js";
import { attachmentQuota, attachmentTapAction, planAttachmentAdds } from "../../pi-hub-web/model-attachments.js";
import { sessionIdsInGroup, shareTurnMarkdown } from "../../pi-hub-web/selection-model.js";
import { allReadAt } from "../../pi-hub-web/model-status.js";
import { sessionActionIds } from "../../pi-hub-web/model-actions.js";
import { composerPanelItems, composerPanelLabelKey } from "../../pi-hub-web/model-composer-panel.js";
import { shouldAutoRead } from "../../pi-hub-web/model-speech.js";
import { liveSlotView } from "../../pi-hub-web/model-live.js";
import { settingsItemRegistry, settingsSections } from "../../pi-hub-web/model-settings.js";
import { pluginsView } from "../../pi-hub-web/model-plugins.js";
import { drawerSearchState } from "../../pi-hub-web/model-search.js";
import { rowMenuTrigger, workspaceMenuActions } from "../../pi-hub-web/model-menu.js";
import {
  nativeSlashRoute,
  parseNativeSlash,
  slashArgumentCandidates,
  slashCandidates,
  slashCompletionAt,
  updateDecision,
} from "../../pi-hub-web/model-update.js";
import { serverStatusView } from "../../pi-hub-web/model-status-view.js";
import { firstRunGuide } from "../../pi-hub-web/model-firstrun.js";
import {
  formatContextWindow,
  formatTokens,
  turnUsageLine,
  usageActionTarget,
  usageStatRows,
} from "../../pi-hub-web/model-format.js";
import { findFileRefs } from "../../pi-hub-web/model-filelinks.js";
import { codeBlockCopy } from "../../pi-hub-web/markdown.js";
import {
  capDraftEditKeys,
  decodeDrafts,
  draftPayloadDecode,
  draftPayloadEncode,
  draftRecordKey,
  draftRetentionPlan,
  draftSourceHash,
  draftStatus,
  encodeDrafts,
} from "../../pi-hub-web/model-drafts.js";
import { rewindPoints } from "../../pi-hub-web/rewind-points.js";
import { shareCardExcerpt, shareCardLayout, shareCardModel } from "../../pi-hub-web/model-share-card.js";
import { buildGatewayRequest, piConfigSummary } from "../../pi-hub-web/model-pi-config.js";
import {
  uiRequestApply,
  uiRequestErrorKey,
  uiRequestExpired,
  uiRequestPayload,
  uiRequestRemainingMs,
} from "../../pi-hub-web/model-ui-request.js";
import {
  nextSubagentToken,
  steerPlan,
  steerResultText,
  subagentSwitchPlan,
} from "../../pi-hub-web/subagent.js";
import {
  movePinned,
  parsePinned,
  pinnedFirst,
  serializePinned,
  togglePinned,
} from "../../pi-hub-web/pins.js";
import {
  activeWorkspaceGroupTab,
  createWorkspaceGroup,
  createWorkspaceGroupWithPaths,
  deleteWorkspaceGroup,
  groupOfWorkspace,
  moveWorkspaceGroup,
  moveWorkspaceToGroup,
  moveWorkspacesToGroup,
  normalizeWorkspaceGroups,
  parseWorkspaceGroups,
  renameWorkspaceGroup,
  resolveGroupTab,
  serializeWorkspaceGroups,
  workspaceGroupTabs,
  workspaceInGroupTab,
} from "../../pi-hub-web/workspace-groups.js";
import { entryTypeLabel, mergeEntries, staleCursorPlan } from "../../pi-hub-web/session-entries.js";
import { removeSessionRow } from "../../pi-hub-web/model-delete.js";
import {
  formatCost,
  formatDateParts,
  formatDecimal,
  formatFileSize,
  formatNumber,
  formatPercent,
  localeTagOf,
  relativeTimeSlot,
} from "../../pi-hub-web/locale-format.js";
import { searchRowMatches, searchablePreview } from "../../pi-hub-web/drawer-search.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "../..");

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const ROOT = path.resolve(opt("--root", DEFAULT_ROOT));
const FIXTURES_DIR = path.resolve(opt("--fixtures-dir", path.join(ROOT, "plans/cross-platform/fixtures/intents")));
// N6（rewind-any-point-r1）：跨端回退点夹具独立于 intents 真源（A13 夹具集合等式不受影响），
// 默认与 `fixtures/intents` 同级 `fixtures/rewind`，可用 `--rewind-fixtures-dir` 覆盖。
const REWIND_FIXTURES_DIR = path.resolve(
  opt("--rewind-fixtures-dir", path.join(path.dirname(FIXTURES_DIR), "rewind")),
);

/** 域 → 本端真实函数。域名 = 真源文件名去 `.json`。 */
const DISPATCH = {
  "run-visibility": (input) => collapseRunVisibility(input.turnHasExpandedGroup, input.viewportInProcessMiddle),
  "jump-controls": (input) =>
    jumpControlsVisibility({
      following: input.following,
      atBottom: input.atBottom,
      direction: input.direction,
    }),
  "jump-direction": (input) =>
    input.eps === undefined
      ? jumpDirectionAfter(input.prevTop, input.nextTop, input.current)
      : jumpDirectionAfter(input.prevTop, input.nextTop, input.current, input.eps),
  "process-viewport": (input) => viewportInExpandedProcessMiddle(input),
  // B-1：fixture 键从未 rememberFold ⇒ 记忆为空；与安卓 `override = null` 同义（只覆盖 touched=false 段，
  // web 的 touched⇒null 与安卓 override:Boolean? 语义不同，不在此跨端夹具口径内）。
  "fold-open": (input) =>
    resolveFoldOpen("fixture:fold-open", {
      foldedAll: input.foldedAll === true,
      touched: false,
      auto: input.auto === true,
      runCollapsed: input.runCollapsed === true,
    }),
  // B-2：fixture 的 items 是两端共同最小视图，此处只做「毫秒 → ISO / sessions / rows」形状映射，排序与 tie-break 全走真函数。
  "workspace-sort": (input) => {
    const items = (input.items ?? []).map((it) => ({
      path: it.path,
      lastUsedAt: new Date(Number(it.lastUsedAtMs)).toISOString(),
      sessions: it.sessionCount,
      rows: [],
    }));
    const order = Array.isArray(input.interactionOrder) ? input.interactionOrder : [];
    const ctx = {
      activePath: order[0],
      recentWorkspaces: order.slice(1),
      previousOrder: Array.isArray(input.previousOrder) ? input.previousOrder : [],
    };
    return sortWorkspaceGroups(items, input.mode, ctx).map((g) => g.path ?? "");
  },
  // B-3：fixture 的 sessions 构造组内行（updatedAtMs → ISO）；streaming/liveSessions 保持空（只测组内行与已读口径）。
  "group-indicator": (input) => {
    const rows = (input.sessions ?? []).map((s) => ({
      id: s.id,
      cwd: input.cwd,
      live: s.live,
      status: s.status,
      lastStatus: s.lastStatus,
      updatedAt: new Date(Number(s.updatedAtMs)).toISOString(),
    }));
    const ctx = {
      streaming: false,
      sessionId: input.currentId ?? null,
      liveSessions: [],
      readAtMs: input.readAt ?? {},
      currentId: input.currentId ?? null,
    };
    return groupIndicator({ cwd: input.cwd, rows }, ctx);
  },
  // B-4：web dequeuePlan 的 docs/images 与安卓 attachments/tailPaths 形状不同 ⇒ 共同期望只取 count/text/rows。
  "dequeue-plan": (input) => {
    const plan = dequeuePlan(
      { steering: input.steering ?? [], followUp: input.followUp ?? [] },
      input.currentText ?? "",
    );
    return {
      count: plan.count,
      text: plan.text,
      rows: plan.rows.map((r) => ({ kind: r.kind, index: r.index, text: r.text })),
    };
  },
  // B-5：fixture 输入字段 `uri`/`hubPath` 对应 web 侧 `src`/`path`。
  "attachment-tap": (input) =>
    attachmentTapAction({ isImage: input.isImage === true, src: input.uri, path: input.hubPath }),
  // B-6：跨端条目 `op=select-all-targets`（全部行属当前组，web 侧按组过滤走 `sessionIdsInGroup`，
  // 与安卓 `selectAllTargets` 的共同交集；cwd 归一化/空 id/去重差异仍走单端夹具）；
  // 单端 web 条目 `op=session-ids-in-group`。
  "selection": (input) => {
    const op = input.op ?? "session-ids-in-group";
    if (op !== "session-ids-in-group" && op !== "select-all-targets") {
      throw new Error(`web selection 无 op ${op}`);
    }
    return sessionIdsInGroup(input.rows, input.cwd);
  },
  // B-7：单端夹具（几何口径与安卓 touchMenuPlacement 不同源，见 INTENT-B B-7 备注）。
  "menu-placement": (input) => menuPlacement(input.anchorRect, input.menuSize, input.viewport, input.gap ?? 10),
  // B-9：一键已读（web allReadAt ↔ 安卓 withAllReadAt）：时间戳取 max(now, updatedMs, 旧值)。
  "all-read-at": (input) => allReadAt(input.readAt ?? {}, input.sessions ?? [], input.nowMs ?? 0),
  // ---------- dual-client-align-r2 B-10..B-35 + user-todo-20261221-r3 B-36（阶段 2 晋升的共享夹具）----------
  "session-actions": (input) => sessionActionIds(input.hasSession === true),
  // B-11：label-keys 条目带 input.ids，其余条目验项表本身（send-mode-hint 仅 android，web 显式 skip）。
  "composer-panel": (input) =>
    Array.isArray(input?.ids) ? input.ids.map((id) => composerPanelLabelKey(id)) : composerPanelItems(),
  "tts-plain": (input) => speechText(input.markdown),
  "auto-read": (input) => shouldAutoRead(input.pref),
  "live-slot": (input) => liveSlotView(input.count, input.cap),
  "settings-sections": (input) => {
    if (input?.op === "items") return settingsItemRegistry();
    if (input?.op === "titles") return settingsSections(input.locale).map((s) => s.title);
    return settingsSections(input?.locale).map((s) => s.id);
  },
  "plugins-view": (input) => pluginsView(input),
  "workspace-merge": (input) => mergeWorkspaces(input.server ?? [], input.local ?? [], input.activeCwd ?? ""),
  "drawer-search": (input) => drawerSearchState(input),
  "workspace-menu": (input) => workspaceMenuActions(input),
  "row-menu-trigger": (input) => rowMenuTrigger(input.pressedMs, input.thresholdMs),
  "update-decision": (input) => updateDecision(input),
  "server-status": (input) => serverStatusView(input),
  "first-run-guide": (input) => firstRunGuide(input.reach),
  "turn-usage-line": (input) => turnUsageLine(input),
  "format-tokens": (input) => formatTokens(input.n),
  "format-context-window": (input) => formatContextWindow(input.n),
  "generating-label": (input) => generatingLabel(input.totalTokens),
  "share-turn": (input) => shareTurnMarkdown(input.item),
  "message-menu": (input) => messageMenuActions(input),
  "user-bubble": (input) => userBubbleCollapsed(input.key, input.collapsed, input.multiselect, input.longText),
  "file-refs": (input) => findFileRefs(input.text, input.cwd ?? null),
  "code-block-copy": (input) => codeBlockCopy(input),
  "attach-quota": (input) => attachmentQuota(input.imageCount, input.totalCount, input.isImage, input.size),
  // B-36：附件多选入列计划（跨端同输入同 `{accepted,rejected,error}`；error 恒为 i18n key）。
  "attach-plan": (input) => planAttachmentAdds(input.existingImageCount, input.existingTotalCount, input.candidates),
  // B-37：摘录图片分享卡片（同一模型/排版常量；op=layout 验排版规范，其余验摘录归一/截断）。
  "share-card": (input) => {
    if (input?.op === "layout") return shareCardLayout();
    return shareCardModel(input);
  },
  // B-38：原生 pi 模型/网关配置（op=summary 验脱敏摘要归一，op=request 验网关请求校验/clearKey 语义）。
  "pi-config": (input) => {
    const op = input.op ?? "summary";
    if (op === "summary") return piConfigSummary(input.payload);
    if (op === "request") return buildGatewayRequest(input.payload);
    throw new Error(`web pi-config 无 op ${op}`);
  },
  "drafts": (input) => {
    if (input?.op === "encoded") return encodeDrafts(input.entries);
    return Object.keys(decodeDrafts(encodeDrafts(input.entries)));
  },
  // B-44：固定会话/固定工作区（client-audit P1-4）——与 android `Pins.kt` 同一批纯函数同规则。
  "pins": (input) => {
    const op = input.op ?? "";
    if (op === "toggle") return togglePinned(input.list ?? [], input.id);
    if (op === "pinned-first") {
      const items = input.items ?? [];
      return pinnedFirst(items, input.pinnedIds ?? [], (item) => item?.id).map((item) => item?.id);
    }
    if (op === "move") return movePinned(input.list ?? [], input.from, input.to);
    if (op === "parse") return parsePinned(input.raw);
    if (op === "serialize") return serializePinned(input.list ?? []);
    throw new Error(`web pins 无 op ${op}`);
  },
  // B-45：工作区自定义分组（14 个纯函数，X19/workspace-groups-r1）——与 android `WorkspaceGroups.kt` 同口径。
  "workspace-groups": (input) => {
    const op = input.op ?? "";
    const groups = input.groups ?? [];
    if (op === "normalize") return normalizeWorkspaceGroups(groups);
    if (op === "parse") return parseWorkspaceGroups(input.text);
    if (op === "serialize") return serializeWorkspaceGroups(groups);
    if (op === "group-of") return groupOfWorkspace(groups, input.path ?? "");
    if (op === "in-tab") return workspaceInGroupTab(groups, input.tabId ?? "", input.path ?? "");
    if (op === "move-to-group") return moveWorkspaceToGroup(groups, input.path ?? "", input.targetGroupId ?? "");
    if (op === "move-workspaces-to-group") {
      return moveWorkspacesToGroup(groups, input.paths ?? [], input.targetGroupId ?? "");
    }
    if (op === "create") return createWorkspaceGroup(groups, input.name ?? "");
    if (op === "create-with-paths") {
      return createWorkspaceGroupWithPaths(groups, input.name ?? "", input.paths ?? []);
    }
    if (op === "active-tab") return activeWorkspaceGroupTab(groups, input.path ?? "");
    if (op === "rename") return renameWorkspaceGroup(groups, input.id ?? "", input.name ?? "");
    if (op === "delete") return deleteWorkspaceGroup(groups, input.id ?? "");
    if (op === "move-group") return moveWorkspaceGroup(groups, input.id ?? "", input.delta ?? 0);
    if (op === "tabs") return workspaceGroupTabs(groups).map((tab) => tab.id);
    if (op === "resolve-tab") return resolveGroupTab(groups, input.tabId);
    if (op === "tab-indicator") {
      const rows = (input.sessions ?? []).map((s) => ({
        id: s.id,
        cwd: s.cwd,
        live: s.live,
        status: s.status,
        lastStatus: s.lastStatus,
        updatedAt: new Date(Number(s.updatedAtMs)).toISOString(),
      }));
      return workspaceGroupTabIndicator(groups, input.tabId ?? "", {
        rows,
        liveSessions: [],
        streaming: false,
        sessionId: input.currentId ?? null,
        readAtMs: input.readAt ?? {},
        currentId: input.currentId ?? null,
      });
    }
    throw new Error(`web workspace-groups 无 op ${op}`);
  },
  // B-46：排队改序/切 kind/快照合并（queue-reorder-r1 X22）——与 android `QueueOps.kt` 同口径。
  "queue-ops": (input) => {
    const projectRow = (row) => ({
      id: row?.id ?? null,
      kind: row?.kind ?? "",
      index: row?.index ?? 0,
      text: row?.text ?? "",
      source: row?.source ?? "unknown",
      sourceTag: row?.sourceTag ?? null,
      locked: row?.locked === true,
      legacy: row?.legacy === true,
    });
    const projectRows = (rows) => (Array.isArray(rows) ? rows.map(projectRow) : []);
    const projectPlan = (plan) =>
      plan === null || plan === undefined
        ? null
        : {
            id: plan.id,
            from: { kind: plan.from.kind, index: plan.from.index },
            to: { kind: plan.to.kind, index: plan.to.index },
            omitIndex: plan.omitIndex,
            noop: plan.noop,
            next: projectRows(plan.next),
          };
    const op = input.op ?? "";
    if (op === "strip") {
      const r = stripQueuedAttachments(input.text ?? "");
      return { text: r.text, paths: r.docs.map((doc) => doc.path) };
    }
    if (op === "items") return projectRows(queueItemsOf(input.frame ?? {}));
    if (op === "supports") return queueSupportsReorder(input.frame ?? {});
    if (op === "with-rows") {
      const q = queueWithRows(input.queue ?? {}, input.rows ?? []);
      return {
        version: q.version ?? null,
        steering: q.steering,
        followUp: q.followUp,
        items: projectRows(q.items),
      };
    }
    if (op === "move") {
      return projectPlan(movePlan(input.rows ?? [], input.id ?? "", input.toKind ?? "", input.toIndex));
    }
    if (op === "toggle-target") {
      const target = toggleKindTarget(input.item, input.snapshot ?? []);
      return { kind: target.kind, index: target.index };
    }
    if (op === "toggle-plan") {
      return projectPlan(toggleKindPlan(input.rows ?? [], input.id ?? ""));
    }
    if (op === "drag") {
      return projectPlan(dragPlan(input.rows ?? [], input.id ?? "", input.toKind ?? "", input.toIndex));
    }
    if (op === "reconcile") {
      return reconcileQueuedAttachments(input.records ?? [], input.rows ?? []).map((record) => ({
        id: record.id ?? null,
        text: record.text ?? "",
      }));
    }
    if (op === "apply-snapshot") {
      const result = applyQueueSnapshot(input.prev ?? null, input.frame ?? {}, { inFlight: input.inFlight === true });
      return {
        stale: result.stale,
        steering: result.queue.steering ?? [],
        followUp: result.queue.followUp ?? [],
        items: result.queue.items == null ? null : projectRows(result.queue.items),
        version: result.queue.version ?? null,
      };
    }
    if (op === "request-body") {
      const plan = input.plan;
      if (!plan || !plan.id) return null;
      return queueMoveRequestBody(plan, input.expectedVersion ?? null, input.opId ?? "");
    }
    if (op === "removed") return removedQueueTexts(input.prev ?? {}, input.next ?? {});
    if (op === "source-badge") return sourceBadgeOf(input.item ?? null);
    throw new Error(`web queue-ops 无 op ${op}`);
  },
  // B-47：压缩前历史条目（mergeEntries/staleCursorPlan/entryTypeLabel）+ 删除帧摘行（removeSessionRow）。
  "entries-delete": (input) => {
    const op = input.op ?? "";
    if (op === "label-cases") return (input.types ?? []).map((type) => entryTypeLabel(type));
    if (op === "merge") {
      const merged = mergeEntries(input.prev, input.page);
      return {
        entries: merged.entries.map((entry) => ({ id: entry.id, type: entry.type, preview: entry.preview })),
        leafId: merged.leafId ?? null,
        nextSince: merged.nextSince ?? null,
      };
    }
    if (op === "stale") return staleCursorPlan(input.attempts ?? 0, input.stale === true);
    if (op === "remove") {
      const result = removeSessionRow(input.rows ?? [], input.id ?? "", input.total);
      return {
        ids: result.sessions.map((row) => row.id),
        total: result.sessionTotal,
        removed: result.removed,
      };
    }
    throw new Error(`web entries-delete 无 op ${op}`);
  },
  // B-48：历史分页合并（X5）——web `model-view.js#mergeNewestPage` ↔ android `HistoryPaging.kt#mergeNewestPage`。
  "history-paging": (input) => {
    if ((input.op ?? "merge-newest") !== "merge-newest") throw new Error(`web history-paging 无 op ${input.op}`);
    const cached = (input.cached ?? []).map((message) => ({ ...message }));
    const fresh = (input.fresh ?? []).map((message) => ({ ...message }));
    return mergeNewestPage(cached, fresh).map((message) => ({
      entryId: typeof message.entryId === "string" ? message.entryId : null,
      tag: typeof message.tag === "string" ? message.tag : null,
    }));
  },
  // B-49：locale 格式化（X17）——与 android `LocaleFormat.kt` 同输入同输出。
  "locale-format": (input) => {
    const toNumber = (value) => {
      if (value === "NaN") return NaN;
      if (value === "Infinity") return Infinity;
      if (value === "-Infinity") return -Infinity;
      return value;
    };
    const op = input.op ?? "";
    const locale = input.locale ?? "zh-CN";
    if (op === "tag-cases") return (input.locales ?? []).map((value) => localeTagOf(value));
    if (op === "decimal") return formatDecimal(toNumber(input.value), input.digits ?? 0, locale);
    if (op === "number") return formatNumber(toNumber(input.value), locale);
    if (op === "percent") return formatPercent(toNumber(input.value), input.digits ?? 1, locale);
    if (op === "cost") return formatCost(toNumber(input.value), input.digits ?? 3, locale);
    if (op === "file-size") return formatFileSize(input.bytes, locale);
    if (op === "date") {
      const date = new Date(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0);
      const parts = formatDateParts(date, locale);
      return { month: parts.month, day: parts.day, time: parts.time };
    }
    if (op === "relative") return relativeTimeSlot(input.deltaMs);
    throw new Error(`web locale-format 无 op ${op}`);
  },
  // B-50：搜索判据/摘要 + 路径归一/展示 + 工作区分档边界（X1/X2/X3/X4/X13）——与 android 同口径。
  "search-path": (input) => {
    const op = input.op ?? "";
    if (op === "searchable-preview") return searchablePreview(input.preview);
    if (op === "row-matches") return searchRowMatches(input.row ?? {}, input.needle ?? "");
    if (op === "normalize-cwd") return normalizeWorkspacePath(input.raw ?? null);
    if (op === "path-label") return displayPathLabel(input.path ?? null, input.home ?? null);
    if (op === "tier") {
      return workspaceTier(input.lastUsedMs, input.nowMs, input.warmDays ?? undefined, input.coldDays ?? undefined);
    }
    if (op === "preview-limit") return workspacePreviewLimit(input.total, input.active === true);
    if (op === "guess-home") return guessHome(input.paths ?? []);
    throw new Error(`web search-path 无 op ${op}`);
  },
  // B-43：内容编辑草稿（draftEdits / message-edit + rewind-edit）——与 android `Drafts.kt` 同一批纯函数同规则。
  "draft-records": (input) => {
    const op = input.op ?? "";
    if (op === "key-cases") {
      return (input.cases ?? []).map((c) => draftRecordKey(c.sessionKey, c.kind, c.targetRef));
    }
    if (op === "payload") {
      // 复用 encodeDrafts/decodeDrafts 行式转义承载 JSON payload 串（B-32/X45 零改动兼容）。
      return (input.cases ?? []).map((c) => {
        const key = String(c.recordKey ?? "k");
        const encoded = encodeDrafts([[key, draftPayloadEncode(c.record)]]);
        const back = decodeDrafts(encoded);
        return draftPayloadDecode(back[key] ?? "");
      });
    }
    if (op === "hash") return (input.texts ?? []).map((text) => draftSourceHash(text));
    if (op === "status") return draftStatus(input.record, input.source, input.now);
    if (op === "cap") return (input.batches ?? []).map((keys) => capDraftEditKeys(keys));
    if (op === "retention") {
      return draftRetentionPlan(input.records, {
        now: input.now,
        max: input.max,
        ttlMs: input.ttlMs,
        orphanTtlMs: input.orphanTtlMs,
        deletedSessions: input.deletedSessions,
      });
    }
    throw new Error(`web draft-records 无 op ${op}`);
  },
  "usage-stats": (input) =>
    input?.op === "action-target" ? usageActionTarget() : usageStatRows(input.stats),
  "touch-target": (input) => touchTargetMin(input.surface),
  // B-35：与 B-4 同源取回（共同期望只取 order/degraded/count/text，附件登记形状两端不同）。
  "abort-plan": (input) => {
    const plan = abortPlan(
      { steering: input.steering ?? [], followUp: input.followUp ?? [] },
      { currentText: input.currentText ?? "", clearOk: input.clearOk !== false },
    );
    return { order: plan.order, degraded: plan.degraded, count: plan.count, text: plan.text };
  },
  // B-39：斜杠命令语义统一（client-audit P0-2）——命令路由 / 候选 / 子命令参数 / 补全上下文，
  // 与 android `NativeSlash.kt` 同一输入同一结果；canonical 规则源是 web `model-update.js`。
  "slash": (input) => {
    const commands = Array.isArray(input.commands) ? input.commands : [];
    const normalizeName = (c) => String(c?.name ?? "").replace(/^\/+/, "");
    const op = input.op;
    if (op === "parse") {
      const parsed = parseNativeSlash(input.text ?? "", commands);
      return parsed ? { name: parsed.name, args: parsed.args, source: parsed.cmd?.source ?? null } : null;
    }
    if (op === "route") {
      const route = nativeSlashRoute(input.text ?? "", commands);
      return route ? { kind: route.kind, name: route.parsed.name, args: route.parsed.args } : null;
    }
    if (op === "candidates") {
      return slashCandidates(commands, input.query ?? "", input.limit ?? 8).map(normalizeName);
    }
    if (op === "argCandidates") {
      return slashArgumentCandidates(input.command ?? null, input.prefix ?? "", input.limit ?? 8).map((x) => ({
        command: x.command,
        value: x.value,
        description: x.description,
        source: x.source,
      }));
    }
    if (op === "completion") {
      const text = input.text ?? "";
      const caret = input.caret ?? text.length;
      const ctx = slashCompletionAt(text, caret, commands);
      if (!ctx) return null;
      if (ctx.kind === "argument") {
        return { kind: "argument", command: ctx.command, prefix: ctx.prefix, from: ctx.from, to: ctx.to };
      }
      return { kind: "command", needle: ctx.needle, from: ctx.from, to: ctx.to };
    }
    throw new Error(`web slash 无 op ${op}`);
  },
  // B-40：扩展 UI 请求状态机与载荷语义（client-audit P1-1）——与 android `UiRequestState.kt` 同一输入同一结果。
  "ui-request": (input) => {
    const op = input.op ?? "";
    if (["enqueue", "answer", "cancel", "expire"].includes(op)) {
      const next = uiRequestApply(input.queue ?? [], input.answered ?? [], op, input.uiId ?? "");
      return { queue: next.queue, answered: next.answered, head: next.queue[0] ?? null };
    }
    if (op === "payload") return uiRequestPayload(input.method, input.action, input.value);
    if (op === "countdown") {
      return {
        remainingMs: uiRequestRemainingMs(input.receivedAt, input.timeoutMs ?? null, input.nowMs),
        expired: uiRequestExpired(input.receivedAt, input.timeoutMs ?? null, input.nowMs),
      };
    }
    if (op === "errorKey") return uiRequestErrorKey(input.status ?? 0, input.errorCode ?? null);
    throw new Error(`web ui-request 无 op ${op}`);
  },
  // B-41：子代理 steer 计划与回执（client-audit P1-2）——web `subagent.js` canonical；
  // plan 比 {ok,reason} 或 {ok,method,path,body}；reply 比 {ok,clear,disable,code,key}（本地化字不入夹具）。
  "subagent-steer": (input) => {
    const op = input.op ?? "plan";
    if (op === "plan") {
      const plan = steerPlan({
        capabilities: input.capabilities,
        runId: input.runId,
        session: input.session,
        text: input.text,
        steerable: input.steerable,
      });
      if (!plan.ok) return { ok: false, reason: plan.reason };
      return { ok: true, method: plan.method, path: plan.path, body: plan.body };
    }
    if (op === "reply") {
      const body = typeof input.code === "string" && input.code ? { error: { code: input.code } } : null;
      const reply = steerResultText(input.status, body);
      return { ok: reply.ok, clear: reply.clear, disable: reply.disable, code: reply.code, key: reply.key };
    }
    throw new Error(`web subagent-steer 无 op ${op}`);
  },
  // B-42：子代理切换计划（client-audit P1-3）——与 android `SubagentRuns.kt` 同 reason 枚举 + 世代号口径。
  "subagent-switch": (input) => {
    const op = input.op ?? "switch";
    if (op === "generation") return { token: nextSubagentToken(input.previousToken) };
    if (op === "switch") {
      const plan = subagentSwitchPlan({
        agents: input.agents,
        currentRunId: input.currentRunId,
        runId: input.runId,
      });
      if (!plan.ok) return { ok: false, reason: plan.reason };
      return {
        ok: true,
        childRunId: plan.childRunId,
        childSessionId: plan.childSessionId,
        cancelPoll: plan.cancelPoll,
        bumpGeneration: plan.bumpGeneration,
        scrollTop: plan.scrollTop,
        keepParentSession: plan.keepParentSession,
      };
    }
    throw new Error(`web subagent-switch 无 op ${op}`);
  },
};

/**
 * 阶段 2 post-promotion 复核（dual-client-align-r2 g0 2026-12-20；user-todo-20261221-r3 spec-sync 扩到 B-36；client-pi-config-r1 扩到 B-38）：B-10..B-38 正样本已晋升到顶层 `fixtures/intents/`，
 * `pending/bad-samples.json` 保留作阴控。本函数校验：
 *   - `pending/bad-samples.json` 形状合法（{id,intent,why}，intent ∈ B-10..B-38，kind ∈ output|wiring 及对应字段）；
 *   - bad-samples 的 id 不与活跃真源撞号；
 *   - 活跃真源（activeEntries，带 `intent` 字段）对 B-10..B-38 每条意图至少 1 条正样本；
 *   - bad-samples 对 B-10..B-38 每条意图至少 1 条坏样本（若 pending 目录仍有旧式正样本文件也按旧形状校验，向后兼容）。
 * 返回 `{errors, positive, bad, intents}`。
 */
export function validatePending(pendingDir, activeIds = new Set(), activeEntries = []) {
  const errors = [];
  const ids = new Set(activeIds);
  const INTENTS = Array.from({ length: 29 }, (_, i) => `B-${i + 10}`);
  if (!fs.existsSync(pendingDir)) return { errors: [`缺 pending 目录 ${pendingDir}`], positive: 0, bad: 0, intents: [] };
  const files = fs.readdirSync(pendingDir).filter((f) => f.endsWith(".json")).sort();
  const positiveIntents = new Set();
  for (const entry of activeEntries) {
    if (entry && INTENTS.includes(entry.intent)) positiveIntents.add(entry.intent);
  }
  const badIntents = new Set();
  let positive = activeEntries.filter((entry) => entry && INTENTS.includes(entry.intent)).length;
  let bad = 0;
  if (!files.includes("bad-samples.json")) errors.push("缺 pending/bad-samples.json 阴控文件");
  for (const file of files) {
    let arr;
    try {
      arr = JSON.parse(fs.readFileSync(path.join(pendingDir, file), "utf8"));
    } catch (err) {
      errors.push(`${file}: 不是合法 JSON（${err.message}）`);
      continue;
    }
    if (!Array.isArray(arr)) { errors.push(`${file}: 顶层必须是数组`); continue; }
    if (file === "bad-samples.json") {
      for (const entry of arr) {
        bad += 1;
        if (!entry || typeof entry !== "object") { errors.push("bad-samples.json: 条目必须是对象"); continue; }
        if (typeof entry.id !== "string" || !entry.id) errors.push("bad-samples.json: 缺 id");
        else if (ids.has(entry.id)) errors.push(`bad-samples.json: id 重复 ${entry.id}`);
        else ids.add(entry.id);
        if (!INTENTS.includes(entry.intent)) errors.push(`${entry.id}: intent=${entry.intent} 不在 B-10..B-38`);
        else badIntents.add(entry.intent);
        if (!String(entry.why ?? "").trim()) errors.push(`${entry.id}: 缺 why`);
        if (entry.kind === "wiring") {
          if (!String(entry.mutation ?? "").trim()) errors.push(`${entry.id}: kind=wiring 缺 mutation`);
        } else if (entry.kind === "output") {
          if (!("wrongExpected" in entry)) errors.push(`${entry.id}: kind=output 缺 wrongExpected`);
        } else {
          errors.push(`${entry.id}: kind=${entry.kind} 非法（应 output|wiring）`);
        }
      }
      continue;
    }
    // 向后兼容：若还有未晋升的 pending 正样本文件，按旧形状校验。
    for (const entry of arr) {
      positive += 1;
      if (!entry || typeof entry !== "object") { errors.push(`${file}: 条目必须是对象`); continue; }
      if (typeof entry.id !== "string" || !entry.id) { errors.push(`${file}: 缺 id`); continue; }
      if (ids.has(entry.id)) errors.push(`${file}: id 重复 ${entry.id}`);
      else ids.add(entry.id);
      if (!("input" in entry)) errors.push(`${file} (${entry.id}): 缺 input`);
      if (!("expected" in entry)) errors.push(`${file} (${entry.id}): 缺 expected`);
      if (entry.sides !== undefined) {
        const sides = entry.sides;
        if (!Array.isArray(sides) || !sides.length || sides.some((x) => x !== "web" && x !== "android")) {
          errors.push(`${file} (${entry.id}): sides 必须是 web|android 非空数组`);
        }
      }
      if (entry.intent !== undefined) {
        if (!INTENTS.includes(entry.intent)) errors.push(`${file} (${entry.id}): intent=${entry.intent} 不在 B-10..B-38`);
        else positiveIntents.add(entry.intent);
      } else {
        errors.push(`${file} (${entry.id}): 缺 intent`);
      }
    }
  }
  for (const intent of INTENTS) {
    if (!positiveIntents.has(intent)) errors.push(`缺正样本：${intent} 在活跃真源没有夹具`);
    if (!badIntents.has(intent)) errors.push(`缺坏样本：${intent} 在 bad-samples.json 没有阴样本`);
  }
  return { errors, positive, bad, intents: Array.from(new Set([...positiveIntents, ...badIntents])).sort() };
}

const canonical = (value) => JSON.stringify(value, (_k, v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
    : v,
);

/**
 * N6（rewind-any-point-r1）+ rewind-fidelity-r1：共享回退点夹具（`plans/cross-platform/fixtures/rewind/*.json`）。
 * 每条 `{id, input:{entries, leafId, includeOffPath, includeAllEntries}, expected:{points, activeLeafId}}`；
 * 比两端纯函数共同口径 `entryId/kind/landing/onActivePath/warning/expectedLeaf`；当该 case 的 expected
 * 点带 `preview` 字段时再比预览文本（rewind-fidelity-r1 扩展夹具；截断上限仍属端渲染差异，向量保持短文）。
 * `input.includeAllEntries`（默认 false）透传 `rewindPoints` 第三参（rewind-fidelity-r1 冻结契约 §3）。
 * android 侧由 `RewindPointsTest` 内同值向量对账（测试资源不在 spec-rewind 写面，见 LANE-spec-rewind.md 完成记录）。
 * @param {string} [dir]
 * @returns {{cases:number, pass:number, fail:number, failures:string[]}}
 */
export function checkRewindFixtures(dir = REWIND_FIXTURES_DIR) {
  const out = { cases: 0, pass: 0, fail: 0, failures: [] };
  const bad = (msg) => { out.fail += 1; out.failures.push(msg); };
  if (!fs.existsSync(dir)) {
    bad(`缺回退点夹具目录 ${dir}`);
    return out;
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  if (!files.length) {
    bad(`回退点夹具目录为空 ${dir}`);
    return out;
  }
  for (const file of files) {
    let list;
    try {
      list = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    } catch (err) {
      bad(`${file}: 不是合法 JSON（${err.message}）`);
      continue;
    }
    if (!Array.isArray(list)) { bad(`${file}: 顶层必须是数组`); continue; }
    for (const c of list) {
      const id = c?.id ?? `${file}:<no-id>`;
      if (typeof c?.id !== "string" || !c.id) { bad(`${file}: 缺 id`); continue; }
      if (!c.input || !c.expected || !Array.isArray(c.expected.points)) {
        bad(`${id}: 缺 input/expected.points`);
        out.cases += 1;
        continue;
      }
      out.cases += 1;
      const entries = Array.isArray(c.input.entries) ? c.input.entries : [];
      const byId = new Map(entries.filter((e) => e && typeof e.id === "string").map((e) => [e.id, e]));
      let actual;
      try {
        const result = rewindPoints(entries, c.input.leafId ?? null, {
          includeOffPath: c.input.includeOffPath === true,
          includeAllEntries: c.input.includeAllEntries === true,
        });
        const comparePreview = c.expected.points.some(
          (pt) => pt && typeof pt === "object" && Object.prototype.hasOwnProperty.call(pt, "preview"),
        );
        actual = {
          points: result.points.map((p) => ({
            entryId: p.entryId,
            kind: p.kind,
            landing: p.landing,
            onActivePath: p.onActivePath,
            warning: p.warning ?? null,
            expectedLeaf:
              p.landing === "before" ? (byId.get(p.entryId)?.parentId ?? null) : p.entryId,
            ...(comparePreview ? { preview: p.textPreview ?? "" } : {}),
          })),
          activeLeafId: result.activeLeafId,
        };
      } catch (err) {
        bad(`${id}: 抛异常 ${err.message}`);
        continue;
      }
      if (canonical(actual) === canonical(c.expected)) out.pass += 1;
      else {
        out.fail += 1;
        out.failures.push(
          `${id}: expected=${canonical(c.expected)} actual=${canonical(actual)}`,
        );
      }
    }
  }
  if (out.cases === 0 && out.fail === 0) bad("没有读到任何回退点夹具");
  return out;
}

/**
 * 回退点夹具阴控：好样本全绿；改 kind / 丢 warning / before 用 entry.id 当 expectedLeaf /
 * 漏新类型（compaction）/ all 默认泄漏 settings / usage 泄漏 / 预览字段改错 均必红。
 */
function selftestRewindFixtures() {
  let badCases = 0;
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "pi-hub-rewind-fixtures-selftest-"));
  try {
    const copy = (name) => {
      const dst = path.join(tmp, name);
      fs.cpSync(REWIND_FIXTURES_DIR, dst, { recursive: true });
      return dst;
    };
    const good = checkRewindFixtures(copy("good"));
    if (good.fail === 0 && good.cases > 0) {
      console.log(`[parity-web] PASS rewind selftest 好样本（cases=${good.cases}）`);
    } else {
      badCases += 1;
      console.log(`[parity-web] FAIL rewind selftest 好样本应绿：${good.failures.slice(0, 2).join(" | ")}`);
    }
    const mutate = (name, file, caseId, fn, label) => {
      const dir = copy(name);
      const filePath = path.join(dir, file);
      const list = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const target = caseId ? list.find((c) => c.id === caseId) : list[0];
      if (!target) throw new Error(`selftest 找不到夹具 case=${caseId}（${file}）`);
      fn(target);
      fs.writeFileSync(filePath, `${JSON.stringify(list, null, 2)}\n`);
      const r = checkRewindFixtures(dir);
      if (r.fail > 0) console.log(`[parity-web] PASS rewind selftest ${label}必红`);
      else {
        badCases += 1;
        console.log(`[parity-web] FAIL rewind selftest ${label}仍绿`);
      }
    };
    mutate("kind", "rewind-points-mixed.json", null, (c) => { c.expected.points[1].kind = "user"; }, "system 分类改坏");
    mutate("warning", "rewind-points-mixed.json", null, (c) => { c.expected.points[4].warning = null; }, "漏 dangling warning");
    mutate("landing", "rewind-points-mixed.json", null, (c) => { c.expected.points[1].expectedLeaf = "u2"; }, "before 落点用 entry.id");
    mutate(
      "missing-new-kind",
      "rewind-points-extended.json",
      "rewind-points-extended-default",
      (c) => { c.input.entries.find((e) => e.id === "cp1").type = "unknown_entry"; },
      "漏新类型 compaction（点不在输出里）",
    );
    mutate(
      "all-default-leak",
      "rewind-points-extended.json",
      "rewind-points-extended-default",
      (c) => { c.input.includeAllEntries = true; },
      "all 默认泄漏（includeAll=false 出现 settings 条目）",
    );
    mutate(
      "usage-leak",
      "rewind-points-extended.json",
      "rewind-points-extended-default",
      (c) => {
        c.expected.points.push({
          entryId: "us1",
          kind: "usage",
          landing: "at",
          onActivePath: true,
          warning: null,
          expectedLeaf: "us1",
          preview: "",
        });
      },
      "usage 泄漏（usage 被列为点位）",
    );
    mutate(
      "preview-wrong",
      "rewind-points-extended.json",
      "rewind-points-extended-default",
      (c) => { c.expected.points.find((pt) => pt.entryId === "cp1").preview = "wrong summary"; },
      "预览字段改错（compaction summary）",
    );
    if (badCases) {
      console.log(`[parity-web] FAIL rewind selftest（${badCases} 组没落预期）`);
      return 1;
    }
    console.log("[parity-web] PASS rewind selftest（改 kind/丢 warning/before 落点错/漏新类型/all 默认泄漏/usage 泄漏/预览错必红，好样本必绿）");
    return 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (argv.includes("--rewind-fixtures")) {
  if (argv.includes("--selftest")) process.exit(selftestRewindFixtures());
  const r = checkRewindFixtures();
  for (const f of r.failures) console.log(`[parity-web] FAIL rewind ${f}`);
  console.log(`REWIND-FIXTURES cases=${r.cases} pass=${r.pass} fail=${r.fail}`);
  process.exit(r.fail === 0 ? 0 : 1);
}

function loadFixtures() {
  if (!fs.existsSync(FIXTURES_DIR)) return { rows: [], errors: [`缺夹具目录 ${FIXTURES_DIR}`] };
  const files = fs.readdirSync(FIXTURES_DIR).filter((f) => f.endsWith(".json")).sort();
  if (!files.length) return { rows: [], errors: [`夹具目录为空 ${FIXTURES_DIR}`] };
  const rows = [];
  const errors = [];
  for (const file of files) {
    const domain = file.slice(0, -".json".length);
    let entries;
    try {
      entries = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, file), "utf8"));
    } catch (err) {
      errors.push(`${file}: 不是合法 JSON（${err.message}）`);
      continue;
    }
    if (!Array.isArray(entries)) {
      errors.push(`${file}: 顶层必须是数组`);
      continue;
    }
    for (const entry of entries) rows.push({ ...entry, domain });
  }
  return { rows, errors };
}

const { rows, errors } = loadFixtures();
let cases = 0;
let pass = 0;
let fail = 0;
let skip = 0;

for (const err of errors) {
  console.log(`[parity-web] FAIL ${err}`);
  fail += 1;
}

for (const row of rows) {
  const sides = Array.isArray(row.sides) ? row.sides : ["web", "android"];
  if (!sides.includes("web")) {
    skip += 1;
    continue;
  }
  const fn = DISPATCH[row.domain];
  if (!fn) {
    console.log(`[parity-web] FAIL ${row.id}: 未知域 ${row.domain}`);
    cases += 1;
    fail += 1;
    continue;
  }
  cases += 1;
  let actual;
  let error = null;
  try {
    actual = fn(row.input ?? {});
  } catch (err) {
    error = err;
  }
  if (error) {
    console.log(`[parity-web] FAIL ${row.id}: 抛异常 ${error.message}`);
    fail += 1;
    continue;
  }
  if (canonical(actual) === canonical(row.expected)) {
    pass += 1;
  } else {
    fail += 1;
    console.log(`[parity-web] FAIL ${row.id}: expected=${canonical(row.expected)} actual=${canonical(actual)}`);
  }
}

if (rows.length === 0 && fail === 0) {
  console.log("[parity-web] FAIL 没有读到任何夹具");
  fail += 1;
}

// ---------- --check-pending（阶段 2 待晋升夹具校验；不进 PARITY-WEB 计数，不喂未实装函数） ----------
if (argv.includes("--check-pending")) {
  const idxPending = argv.indexOf("--pending-dir");
  const dir = idxPending >= 0 && argv[idxPending + 1] ? path.resolve(argv[idxPending + 1]) : path.join(FIXTURES_DIR, "pending");
  const activeIds = new Set(rows.map((r) => r.id));
  if (argv.includes("--selftest")) {
    // 阴控（post-promotion）：好样本绿；删一条坏样本/删活跃正样本/与活跃 id 撞号/坏形状必红（临时副本，不动真源）
    let badCases = 0;
    const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "pi-hub-pending-selftest-"));
    try {
      const copy = (name) => {
        const dst = path.join(tmp, name);
        fs.cpSync(dir, dst, { recursive: true });
        return dst;
      };
      const good = validatePending(copy("good"), activeIds, rows);
      if (good.errors.length !== 0) { badCases += 1; console.log(`[parity-web] FAIL pending selftest 好样本应绿：${good.errors.slice(0, 3).join(" | ")}`); }
      else console.log(`[parity-web] PASS pending selftest 好样本（正样本=${good.positive} 坏样本=${good.bad} 意图=${good.intents.length}）`);
      const missingBad = copy("missing-bad");
      const badFile = path.join(missingBad, "bad-samples.json");
      const badArr = JSON.parse(fs.readFileSync(badFile, "utf8")).filter((e) => e.intent !== "B-10");
      fs.writeFileSync(badFile, JSON.stringify(badArr, null, 2));
      const rMissing = validatePending(missingBad, activeIds, rows);
      if (rMissing.errors.some((e) => /缺坏样本：B-10/.test(e))) console.log("[parity-web] PASS pending selftest 删一条坏样本必红（缺坏样本：B-10）");
      else { badCases += 1; console.log(`[parity-web] FAIL pending selftest 删坏样本仍绿：${rMissing.errors.join(" | ")}`); }
      const missingBad36 = copy("missing-bad-36");
      const badFile36 = path.join(missingBad36, "bad-samples.json");
      const badArr36 = JSON.parse(fs.readFileSync(badFile36, "utf8")).filter((e) => e.intent !== "B-36");
      fs.writeFileSync(badFile36, JSON.stringify(badArr36, null, 2));
      const rMissing36 = validatePending(missingBad36, activeIds, rows);
      if (rMissing36.errors.some((e) => /缺坏样本：B-36/.test(e))) console.log("[parity-web] PASS pending selftest 删一条 B-36 坏样本必红（缺坏样本：B-36）");
      else { badCases += 1; console.log(`[parity-web] FAIL pending selftest 删 B-36 坏样本仍绿：${rMissing36.errors.join(" | ")}`); }
      const rNoPos = validatePending(copy("no-pos"), activeIds, rows.filter((r) => r.intent !== "B-12"));
      if (rNoPos.errors.some((e) => /缺正样本：B-12/.test(e))) console.log("[parity-web] PASS pending selftest 活跃真源缺一条意图正样本必红（缺正样本：B-12）");
      else { badCases += 1; console.log(`[parity-web] FAIL pending selftest 缺活跃正样本仍绿：${rNoPos.errors.join(" | ")}`); }
      const brokenShape = copy("broken-shape");
      const bf = path.join(brokenShape, "bad-samples.json");
      const bArr = JSON.parse(fs.readFileSync(bf, "utf8"));
      delete bArr[0].why;
      fs.writeFileSync(bf, JSON.stringify(bArr, null, 2));
      const rShape = validatePending(brokenShape, activeIds, rows);
      if (rShape.errors.some((e) => /缺 why/.test(e))) console.log("[parity-web] PASS pending selftest 坏形状必红（缺 why）");
      else { badCases += 1; console.log(`[parity-web] FAIL pending selftest 坏形状仍绿：${rShape.errors.join(" | ")}`); }
      const dup = validatePending(copy("dup"), new Set([...activeIds, "bad-session-actions-missing-compact"]), rows);
      if (dup.errors.some((e) => /id 重复 bad-session-actions-missing-compact/.test(e))) console.log("[parity-web] PASS pending selftest 与活跃真源 id 撞号必红");
      else { badCases += 1; console.log(`[parity-web] FAIL pending selftest id 撞号仍绿：${dup.errors.join(" | ")}`); }
      if (badCases) { console.log(`[parity-web] FAIL pending selftest（${badCases} 组没落预期）`); process.exit(1); }
      console.log("[parity-web] PASS pending selftest（坏样本/缺正样本/坏形状/撞号必红，好样本必绿）");
      process.exit(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  const result = validatePending(dir, activeIds, rows);
  for (const err of result.errors) console.log(`[parity-web] FAIL pending: ${err}`);
  console.log(`[parity-web] PENDING positive=${result.positive} bad=${result.bad} intents=${result.intents.length}/29 errors=${result.errors.length}`);
  process.exit(result.errors.length ? 1 : 0);
}
console.log(`PARITY-WEB cases=${cases} pass=${pass} fail=${fail} skip=${skip}`);
const pendingDirForInfo = path.join(FIXTURES_DIR, "pending");
if (fs.existsSync(pendingDirForInfo)) {
  const info = validatePending(pendingDirForInfo, new Set(rows.map((r) => r.id)), rows);
  console.log(`[parity-web] INFO pending bad-samples=${info.bad}（B-10..B-38=${info.intents.length}/29；夹具已晋升顶层，不计入本次 cases；errors=${info.errors.length}）`);
}
// N6 共享回退点夹具：不计入 PARITY-WEB cases（A13/intents 集合等式保持 176/159 口径），失败仍使 runner rc=1。
const rewindResult = checkRewindFixtures();
for (const f of rewindResult.failures) console.log(`[parity-web] FAIL rewind ${f}`);
console.log(`REWIND-FIXTURES cases=${rewindResult.cases} pass=${rewindResult.pass} fail=${rewindResult.fail}`);
process.exit(fail === 0 && rewindResult.fail === 0 ? 0 : 1);
