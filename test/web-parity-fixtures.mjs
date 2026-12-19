#!/usr/bin/env node
/**
 * 跨端行为夹具 web 侧 runner（A8）：读真源 `.pi/plans/cross-platform/fixtures/intents/*.json`，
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
 * 用法：node pi-hub-server/test/web-parity-fixtures.mjs [--fixtures-dir <dir>] [--root <suite 根>]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  collapseRunVisibility,
  jumpControlsVisibility,
  jumpDirectionAfter,
  menuPlacement,
  viewportInExpandedProcessMiddle,
} from "../../pi-hub-web/model-view.js";
import { resolveFoldOpen } from "../../pi-hub-web/fold-memory.js";
import { sortWorkspaceGroups } from "../../pi-hub-web/workspaces.js";
import { groupIndicator } from "../../pi-hub-web/model-indicator.js";
import { dequeuePlan } from "../../pi-hub-web/model-queue.js";
import { attachmentTapAction } from "../../pi-hub-web/model-attachments.js";
import { sessionIdsInGroup } from "../../pi-hub-web/selection-model.js";
import { allReadAt } from "../../pi-hub-web/model-status.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "../..");

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const ROOT = path.resolve(opt("--root", DEFAULT_ROOT));
const FIXTURES_DIR = path.resolve(opt("--fixtures-dir", path.join(ROOT, ".pi/plans/cross-platform/fixtures/intents")));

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
};

const canonical = (value) => JSON.stringify(value, (_k, v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
    : v,
);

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

console.log(`PARITY-WEB cases=${cases} pass=${pass} fail=${fail} skip=${skip}`);
process.exit(fail === 0 ? 0 : 1);
