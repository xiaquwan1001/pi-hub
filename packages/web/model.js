// 网页端的纯数据层：历史消息 → 渲染项、工具卡状态文案、时长格式。
// 不碰 DOM，所以能在 node 里直接 import 单测（`test/web-model.mjs`）；渲染与事件处理留在 app.js。
"use strict";

// 本文件只留「每轮用量 / 进度条 / 血缘 / 抽屉行徽标 / 插件标签 / 子代理面板」；
// 格式化、块构建、视图与偏好、更新与斜杠、工作区排序已按域拆到 model-*.js / workspaces.js，
// 末尾按名转出以保持消费者（9 个 web 模块 + 单测）零改动。
import { formatDuration, hasTurnUsage } from "./model-format.js";
import { endpointPath } from "./protocol-path.js";
import { normalizeWorkspacePath } from "./workspaces.js";
import { t } from "./i18n.js";
import { PEEK_NOTE_DESKTOP, PEEK_NOTE_IDLE, PEEK_NOTE_OWNER_UNAVAILABLE, PEEK_NOTE_VIEWER } from "./model-status.js";

/**
 * 「每轮回答末尾的快捷操作行」落点（对齐安卓 `TurnActions.kt#turnTails`）：
 * **一轮里最后一条定稿的 assistant** 才是宿主；正在流式的那条不挂（正文还会变长，
 * 按键没有稳定落点）。优先选有正文的那条（复制/朗読/用量才有意义），
 * 本轮一条正文都没有（被 abort 的空回答、只跑了工具）时退回最后一条定稿 assistant：
 * 那一轮仍然要能「回滚 / 撤回」——以前这种轮拿不到按键，中断了就撒不回来。
 * 返回顺序 = 会话顺序，供渲染层按 item 对象挂 `.turn-actions`。
 *
 * @param {Array<any>} items `state.items`（historyToItems + 流式事件拼出来的渲染项）
 * @param {{streaming?:boolean}} [opts] 整条会话是否正在生成（尾部那条即使 `streaming` 标还没置上也跳过）
 * @returns {Array<{reply:any, user:any|null, hasUsage:boolean}>}
 */
export function turnTails(items, { streaming = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  const last = list[list.length - 1] ?? null;
  const out = [];
  let turn = null;
  const flush = () => {
    if (!turn) return;
    let reply = null;
    let fallback = null;
    for (let i = turn.length - 1; i >= 0; i -= 1) {
      const m = turn[i];
      if (m.role !== "assistant" || m.streaming) continue;
      if (!fallback) fallback = m;
      if (String(m.text ?? "").trim()) {
        reply = m;
        break;
      }
    }
    if (!reply) reply = fallback;
    const user = turn.find((m) => m.role === "user" && m.messageType !== "custom_message") ?? null;
    if (reply && !(streaming && reply === last)) out.push({ reply, user, hasUsage: turn.some(hasTurnUsage) });
  };
  for (const item of list) {
    if (item.role === "user" && item.messageType !== "custom_message") {
      flush();
      turn = [item];
      continue;
    }
    if (turn) turn.push(item);
    else turn = [item]; // 会话首条 assistant（没有 user 前缀）也算一轮
  }
  flush();
  return out;
}

// ---------- 会话右侧进度条（chat-scroll-r2 lane W） ----------
//
// 刻度口径 = PLAN `docs/archive/r5-paging-focus/PLAN.md` §0.1（r5 起，与安卓同一套）：
// - 刻度集合来自**服务端** `GET /v1/sessions/:id/marks`（会话全局检查点，与已加载多少页无关）；
// - 位置按**序号**均分：`markRatio(k, n) = (k + 0.5) / n`（k 从 0 起、0 = 最旧）——
//   短内容不会把触点挤在一起，像素长度完全不参与；
// - 拖动/点按只决定序号：`markSeekIndex(p, n) = clamp(floor(p * n), 0, n-1)`；
// - 窗口块按「首/末可见刻度序号」给：`markWindow(marks, i, j)`，高度下限 `PROGRESS_WINDOW_MIN_RATIO`。
// 这里全是纯函数（`test/web-model.mjs` 直接 import）：测量与画图在 `web/app.js`。

/** 可见窗口块的最小/最大高度比例（块不短于 6px 视觉，最长不超过半屏）。 */
export const PROGRESS_WINDOW_MIN_RATIO = 0.06;
export const PROGRESS_WINDOW_MAX_RATIO = 0.55;

/**
 * 窗口块的像素长度上限（px）：轮次少的会话里比例窗口会撑到轨道的 50–55%
 * （手机 311–343px / 桌面 288–317px，DRAFT history-reach-r1 §1.2 的实测读数），看着笨重。
 * 只在刻度数 ≤ `PROGRESS_WINDOW_MAX_PX_TICKS` 时启用；刻度多时按比例走（块 = 可见范围）。
 * 96px = 手机 623px 轨道的 15%、桌面 577px 的 17%。
 */
export const PROGRESS_WINDOW_MAX_PX = 96;
/** 窗口块的像素下限（与 `PROGRESS_WINDOW_MIN_RATIO` 同义的兜底，保证细窄时仍可点）。 */
export const PROGRESS_WINDOW_MIN_PX = 6;
/** 超过这么多刻度就退回纯比例（0.55 × 577 = 317px 本来就比 96px 长，硬削会破坏「块 = 可见范围」）。 */
export const PROGRESS_WINDOW_MAX_PX_TICKS = 12;

/** 拖动预览最多字符数（超了加省略号），与安卓 `SCROLL_BAR_PREVIEW_MAX_CHARS` 同值。 */
export const PROGRESS_PREVIEW_MAX_CHARS = 40;

/** 右缘命中区宽度（px）：只有这条竖条内起手才被进度条接管。 */
export const PROGRESS_HIT_WIDTH_PX = 18;

/**
 * 手指 y（视口坐标）→ `#messages.scrollTop` 目标值。**线性、不吸附、不读段数组**：
 * 结果只由 content/viewport/rail 几何决定，换成另一组段首答案一个字节都不变。
 *
 * 距底部目标 `o = (1 - p) * maxScroll`（clamp 0..maxScroll，`maxScroll = contentPx - viewportPx`），
 * 再换算成顶部量的 `scrollTop = maxScroll - o`，等价于 `p * maxScroll`（PLAN §1.1）。
 * 分母是**可滚距离**、不是内容总高：整条轨道都是有效行程，不会在底部留一段拖了不动的死区。
 *
 * r5 起**落点不再走这条映射**（PLAN `docs/archive/r5-paging-focus/PLAN.md` §0.1：`p` 只决定刻度序号，
 * 由 `markSeekIndex` + 跳转到该检查点）。保留它是 chat-scroll-r2 门禁与单测钉住的线性映射口径。
 *
 * @param {{contentPx:number, viewportPx:number, railTopPx:number, railHeightPx:number, fingerY:number}} geo
 * @returns {number} 目标 `scrollTop`（0 = 最旧，content-viewport = 最新）
 */
export function progressScrollTop({ contentPx = 0, viewportPx = 0, railTopPx = 0, railHeightPx = 0, fingerY = 0 }) {
  const content = Number(contentPx) || 0;
  const viewport = Number(viewportPx) || 0;
  const maxScroll = Math.max(0, content - viewport);
  if (maxScroll <= 0 || !(Number(railHeightPx) > 0)) return 0;
  const p = Math.min(1, Math.max(0, (Number(fingerY) - Number(railTopPx)) / Number(railHeightPx)));
  const fromBottom = Math.min(maxScroll, Math.max(0, (1 - p) * maxScroll));
  return Math.min(maxScroll, Math.max(0, maxScroll - fromBottom));
}

/**
 * 「该不该重定位 scrollTop」的唯一判据（R4：把「贴底」与「跟随生成中的尾部增长」拆开）。
 *
 * 三种情况下才重定位，其余一律不动 `scrollTop`：
 * ① `reason:"user"`   用户主动操作（发送 / 点「↓ 最新」/ 进度条手势）—— 无条件；
 * ② `reason:"block"`  新增块（新消息 / 新思考块 / 新工具卡）—— 贴底才跟到新块开头；
 * ③ `reason:"turnEnd"` 轮次结束（assistant_message / turn_end / settled）—— 贴底才收尾。
 * 尾部**同一个气泡/工具卡变长**（流式增量，`grewByBlock === false`）时即使贴底也不动：
 * 每帧滚底会把上方内容不断往上顶，用户看到的就是「会话视角抽搐」。
 *
 * @param {{pinned?:boolean, reason?:"user"|"block"|"turnEnd"|"growth", grewByBlock?:boolean}} [opts]
 * @returns {boolean}
 */
export function shouldRelocate({ pinned = false, reason = "growth", grewByBlock = false } = {}) {
  if (reason === "user") return true;
  if (reason === "block" || grewByBlock) return Boolean(pinned);
  if (reason === "turnEnd") return Boolean(pinned);
  return false;
}

/**
 * 第 k 条刻度（0 = 最旧）在轨道上的 y 比例：`(k + 0.5) / n`，n = 服务端返回的刻度数。
 *
 * 按**次数**均分、不按像素长度（PLAN `docs/archive/r5-paging-focus/PLAN.md` §0.1）：
 * 一段只有一句话的轮次和一段满屏长文占同样一格，短内容不会把触点挤在一起。
 * `k` 越界一律夹到 `[0, n-1]`（拖动到轨底那一格给最后一条刻度）。
 *
 * @param {number} k 刻度序号（0 = 最旧）
 * @param {number} n 刻度总数
 * @returns {number} 0..1（0 = 轨道顶，1 = 轨道底）
 */
export function markRatio(k, n) {
  const count = Math.floor(Number(n) || 0);
  if (count <= 0) return 0;
  const index = Math.min(count - 1, Math.max(0, Math.floor(Number(k) || 0)));
  return (index + 0.5) / count;
}

/**
 * 手指在轨道上的归一位置 `p` → 刻度序号：`clamp(floor(p * n), 0, n-1)`。
 * `p` 只决定**序号**，不决定像素落点（落点 = 该检查点条目的上边缘贴视口顶）。
 *
 * @param {number} p 0..1（0 = 轨道顶/最旧）
 * @param {number} n 刻度总数
 * @returns {number} 刻度序号；`n <= 0` ⇒ -1（没有刻度时不该接管拖动）
 */
export function markSeekIndex(p, n) {
  const count = Math.floor(Number(n) || 0);
  if (count <= 0) return -1;
  const finger = Number(p);
  const clamped = Math.min(1, Math.max(0, Number.isFinite(finger) ? finger : 0));
  return Math.min(count - 1, Math.max(0, Math.floor(clamped * count)));
}

/**
 * 可见窗口块：由「视口里首/末可见刻度的序号」给出（不再用像素比例）。
 *
 * `top = i / n`、`bottom = (j + 1) / n`，块高 `bottom - top` 夹到
 * `[PROGRESS_WINDOW_MIN_RATIO, PROGRESS_WINDOW_MAX_RATIO]`，块顶再夹到 `[0, 1 - 块高]`
 * （到底时块不溢出轨道）。视口里一个刻度都没有（超长单条）时调用方传 i = j = 最近的刻度序号，
 * 块自然退化成最小高度。
 *
 * @param {Array<any>} marks 服务端刻度（只用长度 = n）
 * @param {number} firstVisibleMarkIndex 首可见刻度序号；-1/NaN 夹到 0
 * @param {number} lastVisibleMarkIndex 末可见刻度序号；小于首可见时取首可见
 * @returns {{top:number, height:number}} 0 = 最旧/轨道顶，1 = 最新/轨道底
 */
export function markWindow(marks, firstVisibleMarkIndex, lastVisibleMarkIndex) {
  const n = Array.isArray(marks) ? marks.length : 0;
  if (n <= 0) return { top: 0, height: PROGRESS_WINDOW_MIN_RATIO };
  const clampIndex = (value) => {
    const index = Math.floor(Number(value));
    if (!Number.isFinite(index)) return 0;
    return Math.min(n - 1, Math.max(0, index));
  };
  const first = clampIndex(firstVisibleMarkIndex);
  const last = Math.max(first, clampIndex(lastVisibleMarkIndex));
  const top = first / n;
  const span = (last + 1) / n - top;
  const height = Math.min(PROGRESS_WINDOW_MAX_RATIO, Math.max(PROGRESS_WINDOW_MIN_RATIO, span));
  return { top: Math.min(top, 1 - height), height };
}

/** 像素取两位小数（写进 `style.height/transform` 的精度；0.5px 以下无意义）。 */
const roundPx = (value) => Math.round(value * 100) / 100;

/**
 * 该给窗口块多长的像素上限：刻度不多时用 `PROGRESS_WINDOW_MAX_PX`，刻度多时退回纯比例（= 轨道高）。
 * 切成独立纯函数是为了让「n > 12 退回比例」这条规则可单测，而 `windowBoxPx` 只做几何换算。
 *
 * @param {number} ticks 刻度总数（= 服务端 marks 条数）
 * @param {number} railHeightPx 轨道实测高度（px）
 * @returns {number} 块高上限（px）
 */
export function progressWindowMaxPx(ticks, railHeightPx = 0) {
  const rail = Math.max(0, Number(railHeightPx) || 0);
  const n = Math.floor(Number(ticks) || 0);
  if (n > PROGRESS_WINDOW_MAX_PX_TICKS) return rail; // 纯比例：不设上限
  return Math.min(rail, PROGRESS_WINDOW_MAX_PX);
}

/**
 * 比例窗口（`markWindow` 的输出，0..1）→ 轨道上的像素盒子。
 *
 * 高度先夹到 `[minPx, maxPx]`（`maxPx` 由调用方按刻度数给，见 `progressWindowMaxPx`），
 * 块顶再夹到 `[0, rail - 块高]`：拖到底时块不溢出轨道，拖到顶时贴轨顶。
 * **只换算像素，不改比例语义**：`markWindow` 的 0.06/0.55 与 `markSeekIndex` 的落点映射一个字不动
 * （DRAFT history-reach-r1 §1.4 候选 B「轨道高度 clamp」已否决：那会改拖拽几何）。
 *
 * @param {{top?:number, height?:number, railHeightPx?:number, maxPx?:number, minPx?:number}} box
 *   `top`/`height` 是 0..1 的比例（0 = 轨道顶/最旧）
 * @returns {{top:number, height:number}} 轨道内的像素偏移与像素高度；轨道没测得 ⇒ `{top:0, height:0}`
 */
export function windowBoxPx({ top = 0, height = 0, railHeightPx = 0, maxPx = PROGRESS_WINDOW_MAX_PX, minPx = PROGRESS_WINDOW_MIN_PX } = {}) {
  const rail = Math.max(0, Number(railHeightPx) || 0);
  if (!(rail > 0)) return { top: 0, height: 0 };
  const ratio = Number.isFinite(Number(height)) ? Number(height) : 0;
  const upper = Math.min(rail, Math.max(0, Number.isFinite(Number(maxPx)) ? Number(maxPx) : PROGRESS_WINDOW_MAX_PX));
  const lower = Math.min(upper, Math.max(0, Number.isFinite(Number(minPx)) ? Number(minPx) : PROGRESS_WINDOW_MIN_PX));
  // 保留两位小数：写进 style 之前就定死，避免 0.06 × 623 = 37.379999… 这类浮点尾巴
  const px = roundPx(Math.min(upper, Math.max(lower, ratio * rail)));
  const topRatio = Number.isFinite(Number(top)) ? Number(top) : 0;
  return { top: roundPx(Math.min(rail - px, Math.max(0, topRatio * rail))), height: px };
}

/**
 * 服务端 `/marks` → 刻度渲染列表（纯搬运 + 预览再截一次）。
 *
 * 服务端已经是「一轮一条 user + 该轮最后一条有正文的 ai」的口径，这里**不再**从 items 自算任何刻度
 * （那正是用户报的错：只看得到已加载范围内的检查点）。`index` 保留服务端序号 k（它决定 `markRatio`），
 * 所以缺 `entryId` 的刻度只跳过绘制、不挤占别人的位置。
 *
 * @param {Array<{entryId?:string, kind?:string, preview?:string, turnIndex?:number}>} marks
 * @returns {Array<{index:number, entryId:string, kind:"user"|"ai", preview:string, turnIndex:number|null}>}
 */
export function progressTickMarks(marks) {
  const list = Array.isArray(marks) ? marks : [];
  const out = [];
  list.forEach((mark, index) => {
    const entryId = typeof mark?.entryId === "string" ? mark.entryId : "";
    if (!entryId) return; // 没有 entryId 的刻度跳不过去，画了也点不动
    out.push({
      index,
      entryId,
      kind: mark.kind === "ai" ? "ai" : "user",
      preview: progressPreviewText(mark.preview ?? ""),
      turnIndex: Number.isFinite(Number(mark.turnIndex)) ? Number(mark.turnIndex) : null,
    });
  });
  return out;
}

/**
 * 刻度 → 它在**已加载**渲染项里的下标；拿不到（该检查点还没加载）返回 -1。
 * 映射靠 `entryId`（`blocksToItems` 与 live 项都带这个字段），不用轮次序号猜。
 *
 * @param {{entryId?:string}} mark
 * @param {Array<{entryId?:string|null}>} items
 * @returns {number}
 */
export function resolveMarkItemIndex(mark, items) {
  const id = typeof mark?.entryId === "string" ? mark.entryId : "";
  if (!id) return -1;
  const list = Array.isArray(items) ? items : [];
  return list.findIndex((item) => item?.entryId === id);
}

/**
 * 历史请求路径（`around` 分支）：以 entryId 为中心取前后各约 limit/2 条。
 * 服务端在会话首/尾夹紧；`around` 不在会话里 ⇒ 404 `unknown_entry`（调用方提示「该检查点已不存在」）。
 *
 * @param {string} sessionId
 * @param {string} entryId
 * @param {number} [limit]
 * @returns {string}
 */
export function historyAroundQuery(sessionId, entryId, limit = 60) {
  const base = endpointPath("session-history", { id: sessionId });
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 60;
  return `${base}?limit=${cap}&around=${encodeURIComponent(entryId ?? "")}`;
}

/**
 * 「一键到最早」一次拉全量（`?limit=0`）的条数上限：本机全量 JSON p90 = 1.92MB（DRAFT §3.1），
 * 1200 条覆盖约 99% 的会话；超门就老实退回分页，不赌内存。
 */
export const FULL_MAX_ENTRIES = 1200;

/** 全量拉取是否在体积门内（`total` = 服务端 `/history.total`；未知/NaN 一律不放行）。 */
export function fullFetchAllowed(total, max = FULL_MAX_ENTRIES) {
  const n = Number(total);
  return Number.isFinite(n) && n >= 0 && n <= max;
}

/**
 * 「到最早」的取数方案：门内 `{mode:"full"}`（一次 `limit=0`），超门 `{mode:"paged"}`（保持分页 + 提示）。
 * 纯函数，UI 与请求都照它走，别在 DOM 层另判一次。
 *
 * @param {number} total 服务端 `/history.total`
 * @returns {{mode:"full"|"paged", total:number}}
 */
export function oldestJumpPlan(total) {
  const n = Number(total);
  const known = Number.isFinite(n) && n >= 0 ? n : 0;
  return { mode: fullFetchAllowed(known) ? "full" : "paged", total: known };
}

/**
 * 拖动预览文案：取该轮 user 消息正文的**首个非空行**，超过 `maxChars` 截断加省略号；
 * 只有附件（正文为空）给「（附件）」。只用于提示，不影响落点。
 */
export function progressPreviewText(text, maxChars = PROGRESS_PREVIEW_MAX_CHARS) {
  const line = String(text ?? "")
    .split("\n")
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  if (!line) return t("model.progressAttachmentOnly");
  return line.length > maxChars ? `${line.slice(0, maxChars)}…` : line;
}

/**
 * 起手点是否落在右缘命中区内（`clientX` 从窗口左数，`rightPx` = 消息区右缘）。
 * 只有命中区内才接管手势，其它区域照常滚列表/选文字。
 */
export function progressHitTest(clientX, rightPx, hitWidthPx = PROGRESS_HIT_WIDTH_PX) {
  const x = Number(clientX);
  const right = Number(rightPx);
  if (!Number.isFinite(x) || !Number.isFinite(right)) return false;
  return x <= right && x >= right - hitWidthPx;
}

// ---------- 会话血缘展示（r6-compat lane C-W） ----------
//
// 契约真源：`docs/archive/r6-compat/PLAN.md` §3（服务端 lane C2 落的会话行 `lineage`）。
// 三层：抽屉行徽标（`lineageBadge`）/ 会话头部面包屑（`lineageCrumbs`）/ 新会话插入（`insertSessionRow`）。
// 全部是纯函数（`test/web-model.mjs` 直接 import 夹子行），DOM 与点击在 `web/app.js`。

/** `kind`/`relation` 的展示文案（两处共用一套，不各写一份）；每次调用取当前 locale（键表 `model.lineage*`）。 */
export function lineageBadgeText() {
  const pair = (from, to) => ({ glyph: "", parent: t(`model.lineage${from}`), children: t(`model.lineage${to}`) });
  return { handoff: { ...pair("HandoffFrom", "HandoffTo"), glyph: "⇄" }, fork: { ...pair("ForkFrom", "ForkTo"), glyph: "⑂" } };
}

/** 徽标里的会话短 id 长度（与抽屉里「没有标题时用 id 前 8 位」同一口径）。 */
export const SHORT_ID_LEN = 8;

/** 抽屉/面包屑里的会话短名：id 前 8 位。 */
export function shortSessionId(id, len = SHORT_ID_LEN) {
  const raw = typeof id === "string" ? id : "";
  return raw ? raw.slice(0, len) : "";
}

/** 徽标文案里 `source:"pi"` 的补充标记：来自 pi 原生写的会话头（TUI 的 fork/handoff）。 */
export const LINEAGE_TUI_MARK = "（TUI）";

/** 面包屑最多显示几段（含「当前」）；更长祖先链折叠成行首 `…`。 */
export const LINEAGE_CRUMB_MAX = 3;
/** 面包屑每段的字数上限（顶栏 `#session-sub` 只有一行）。 */
export const LINEAGE_CRUMB_LABEL_MAX = 12;

/**
 * 抽屉行的血缘徽标文案。
 *
 * - 有 `parentId` ⇒ `⇄ 交棒自 <父短id>` / `⑂ 派生自 <父短id>`（按 `relation`），
 *   `source:"pi"` 时补 `（TUI）`（这条边来自会话头，hub 没有交接记录）。
 * - 有 `childIds` ⇒ `⇄ 交棒给 N` / `⑂ 派生出 N`。子边的 `relation` 契约里不单独给，
 *   所以取本行的 `relation`；本行没有父边（父会话行，`relation` 为 null）时问 `childRelationOf(首个子 id)`，
 *   都问不到才按 `fork`（pi 原生分不清 fork/handoff，服务端也是这个兜底口径）。
 * - 没有父也没有子 ⇒ `null`：**无血缘的行一个徽标都不画**（不是画空串占位）。
 *
 * @param {{parentId?:string|null, childIds?:string[], relation?:string|null, source?:string|null}|null} lineage
 * @param {{childRelationOf?:(id:string)=>("fork"|"handoff"|null)}} [opts]
 * @returns {{parent:{relation:string,glyph:string,id:string,short:string,tui:boolean,text:string}|null,
 *            children:{relation:string,glyph:string,ids:string[],count:number,text:string}|null}|null}
 */
export function lineageBadge(lineage, { childRelationOf = null } = {}) {
  if (!lineage || typeof lineage !== "object") return null;
  const parentId = typeof lineage.parentId === "string" && lineage.parentId ? lineage.parentId : null;
  const childIds = (Array.isArray(lineage.childIds) ? lineage.childIds : []).filter((id) => typeof id === "string" && id);
  if (!parentId && !childIds.length) return null;
  const badges = lineageBadgeText();
  const own = badges[lineage.relation] ? lineage.relation : null;
  const parent = parentId
    ? (() => {
        const relation = own ?? "fork";
        const meta = badges[relation];
        const short = shortSessionId(parentId);
        const tui = lineage.source === "pi";
        return { relation, glyph: meta.glyph, id: parentId, short, tui, text: `${meta.glyph} ${meta.parent} ${short}${tui ? LINEAGE_TUI_MARK : ""}` };
      })()
    : null;
  const children = childIds.length
    ? (() => {
        const relation = own ?? childRelationOf?.(childIds[0]) ?? "fork";
        const meta = badges[relation] ?? badges.fork;
        return { relation, glyph: meta.glyph, ids: childIds, count: childIds.length, text: `${meta.glyph} ${meta.children} ${childIds.length}` };
      })()
    : null;
  return { parent, children };
}

/** 子会话列表最多展开几条（其余折叠成「还有 N 个」）。 */
export const LINEAGE_CHILD_SHOW_MAX = 5;

/** 子会话列表的折叠余数文案：不超出上限返回空串（不画这一行）。 */
export function lineageChildRestText(shown, total) {
  const n = Math.max(0, Math.min(Number(shown) || 0, Number(total) || 0));
  const rest = (Number(total) || 0) - n;
  return rest > 0 ? t("model.lineageChildRest", { rest }) : "";
}

/**
 * 会话头部面包屑：`祖先A › 父 › 当前`，**最多 3 段**，更长的祖先链折叠成行首 `…`。
 * 父链一律按 `/v1/sessions` 行的 `lineage.parentId` 往上走（`rowOf` 注入），不另存一份状态；
 * `seen` 防环（坏数据不会把面包屑走成无限循环）。
 * 只有一段（没有父）⇒ 返回空数组：顶栏不显示一条只有自己的「面包屑」。
 *
 * @param {string} id 当前会话
 * @param {(id:string)=>any} rowOf 会话行查询（抽屉里已载入的行）
 * @param {{maxSegments?:number, labelMax?:number}} [opts]
 * @returns {Array<{id:string|null,label:string,current:boolean,ellipsis?:boolean}>}
 */
export function lineageCrumbs(id, rowOf, { maxSegments = LINEAGE_CRUMB_MAX, labelMax = LINEAGE_CRUMB_LABEL_MAX } = {}) {
  if (!id || typeof rowOf !== "function") return [];
  const rawCap = Number(maxSegments);
  const cap = Number.isFinite(rawCap) && rawCap >= 1 ? Math.floor(rawCap) : LINEAGE_CRUMB_MAX;
  const chain = [{ id, label: crumbLabel(rowOf(id), id, labelMax) }];
  const seen = new Set([id]);
  let cur = rowOf(id)?.lineage?.parentId;
  let guard = 0;
  while (cur && typeof cur === "string" && !seen.has(cur) && guard < LINEAGE_CRUMB_MAX * 8) {
    seen.add(cur);
    guard += 1;
    chain.unshift({ id: cur, label: crumbLabel(rowOf(cur), cur, labelMax) });
    cur = rowOf(cur)?.lineage?.parentId;
  }
  if (chain.length < 2) return [];
  const kept = chain.slice(-cap).map((seg, i, all) => ({ id: seg.id, label: seg.label, current: i === all.length - 1 }));
  if (chain.length > cap) kept.unshift({ id: null, label: "…", ellipsis: true, current: false });
  return kept;
}

/** 面包屑一段的文案：会话标题优先（换行压成空格），没有标题退回短 id；超长截断。 */
function crumbLabel(row, id, maxChars) {
  const title = String(row?.name || row?.preview || "").replace(/\s+/g, " ").trim();
  if (!title) return shortSessionId(id);
  const max = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : LINEAGE_CRUMB_LABEL_MAX;
  return title.length > max ? `${title.slice(0, max)}…` : title;
}

/** 面包屑的整行文本（`#session-sub` 的纯文本口径，与可点的分段一一对应）。 */
export function lineageCrumbText(crumbs, separator = " › ") {
  return (Array.isArray(crumbs) ? crumbs : []).map((seg) => seg?.label ?? "").filter(Boolean).join(separator);
}

/** 抽屉里 `new` 徽标的存活时长（30s，PLAN §3.2 的「标 new 徽标 30s」）。 */
export const NEW_BADGE_MS = 30_000;

/** `new` 徽标是否还没过期（`expiresAt` 缺失/坏值 ⇒ 不显示）。 */
export function newRowBadge(expiresAt, now = Date.now()) {
  const at = Number(expiresAt);
  return Number.isFinite(at) && at > Number(now);
}

/**
 * `session_added` 落抽屉（PLAN §3.2）：新行**置顶**，同 id 的旧行按服务端这份最新快照替换
 * （幂等重放/重连不产生重复行）。不改入参、不动当前会话。
 * 置顶能否真的排在组头由 `groupSessions` 的 `updatedAt` 降序决定 ⇒ 调用方负责给新行一个「现在」的时间戳。
 *
 * @param {Array<any>} sessions 抽屉现有行
 * @param {any} row 事件里的 `session`
 * @returns {Array<any>}
 */
export function insertSessionRow(sessions, row) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id) return list;
  return [row, ...list.filter((r) => r?.id !== row.id)];
}

/**
 * `session_added`（reason:"handoff"）要不要弹「交棒已建立」全局 toast（dispatch-r17）：
 * 只在事件会话 cwd 与**当前观察工作区**（当前会话 cwd；无当前会话时 activeCwd/工作区选择）
 * 经 normalize 相等时弹；其它工作区的交棒只插抽屉行，不弹全局浮窗。缺 cwd 一律不弹。
 * @param {any} evRow 事件里的 `session`
 * @param {string} observedCwd 当前观察工作区
 */
export function handoffToastVisible(evRow, observedCwd) {
  const cwd = normalizeWorkspacePath(evRow?.cwd);
  return Boolean(cwd) && cwd === normalizeWorkspacePath(observedCwd);
}

// ---------- peek：这会话能不能实时（peek-mode-r1） ----------

// 三条 peek 提示文案在叶子 `model-status.js`（那里也有它们的 locale 活绑定），这里只转出与消费。

/**
 * `GET /v1/sessions/:id` 详情 → 「能不能连 `/events`」的结论（peek-mode-r1 纯函数）。
 *
 * `/events` 在服务端是 live-only 路由（`requireLive()`）：**没有活指针**时连上去会 spawn pi 并抢
 * owner，用户只想「看一眼」时不该付这个代价。但两种情况连上去零 spawn、而且必须连：
 * `live:true`（hub 在跑）与 `viewer{alive:true, mode:"owner"}`（桌面在写 ⇒ attach 只读跟随，
 * 丢了就是「桌面在写的会话网页不再实时」）。只有显式 `mode:"viewer"` 才不连（回 `404 not_live`）。
 * `viewer` 是服务端**只增**字段，老服务端没有 ⇒ `viewer:null` 降级成「未运行」；`mode` 缺省按
 * `"owner"`（0.5.x 指针只有 pid）；缺字段/坏入参一律稳定降级，不抛。
 *
 * `attachReadOnly` 是更窄的「桌面 owner attach 只读」判据（rewind 预拦）：只有非 live 且活着的
 * `mode:"owner"` 写者、**且 relay 未连接或不支持 `rewind`** 才置真；relay `connected===true` 且
 * `ops` 含 `"rewind"` 时放开确认/执行（服务端转发 control 给桌面 owner）。idle（未运行，发送/回退
 * 会 spawn 接管）与 `mode:"viewer"` 都允许回退。旧 `readOnly = !live` 语义保留给「未连实时流」的
 * 既有消费方。`session.relay` 是服务端 attach 快照只增字段（兼容顶层 `relay`；缺字段/坏值按
 * `{connected:false, ops:[]}` 降级，不因全局 capabilities 误放行）。
 *
 * @param {any} detail
 * @returns {{live:boolean, follow:boolean, viewer:{pid:number|null, alive:boolean, mode:"owner"|"viewer"}|null, ownerUnavailable:boolean, readOnly:boolean, attachReadOnly:boolean, attachRewind:boolean, attachRelay:{connected:boolean, ops:string[], rewind:boolean}, note:string}}
 */
export function peekState(detail) {
  const live = detail?.live === true;
  const ownerUnavailable = detail?.ownerUnavailable === true;
  const raw = detail?.viewer && typeof detail.viewer === "object" ? detail.viewer : null;
  const viewer = raw
    ? {
        pid: Number.isFinite(Number(raw.pid)) ? Number(raw.pid) : null,
        alive: raw.alive === true,
        mode: raw.mode === "viewer" ? "viewer" : "owner",
      }
    : null;
  // 能连 `/events` 的充分条件（两条都不会 spawn）：hub 自己有会话，或活着的桌面写者（attach）。
  const desktopAttach = viewer?.alive === true && viewer.mode === "owner";
  const follow = live || desktopAttach;
  const readOnly = !live;
  // attach relay 连接状态只认服务端快照（`detail.session.relay`，兼容旧/测试形状 `detail.relay`）：
  // 缺字段或坏类型一律降级成未连接 + 空 ops，不因全局 `health.capabilities` 误放行。
  const nestedRelay = detail?.session && typeof detail.session === "object" ? detail.session.relay : null;
  const topRelay = detail?.relay;
  const relayRaw =
    nestedRelay && typeof nestedRelay === "object" && !Array.isArray(nestedRelay)
      ? nestedRelay
      : topRelay && typeof topRelay === "object" && !Array.isArray(topRelay)
        ? topRelay
        : null;
  const relayConnected = relayRaw?.connected === true;
  const relayOps = Array.isArray(relayRaw?.ops) ? relayRaw.ops.filter((op) => typeof op === "string") : [];
  const relayRewind = relayConnected && relayOps.includes("rewind");
  const attachRewind = !live && desktopAttach && relayRewind;
  const attachReadOnly = !live && desktopAttach && !relayRewind;
  // live 时不挂提示行（自己就是 owner，发送不是接管）；归属未知明确提示修复入口（不冒充未运行/发送即启动）；
  // 活指针分两档文案；否则「未运行」。
  const note = live
    ? ""
    : ownerUnavailable
      ? PEEK_NOTE_OWNER_UNAVAILABLE
      : viewer?.alive
        ? desktopAttach
          ? PEEK_NOTE_DESKTOP
          : PEEK_NOTE_VIEWER
        : PEEK_NOTE_IDLE;
  return {
    live,
    follow,
    viewer,
    ownerUnavailable,
    readOnly,
    attachReadOnly,
    attachRewind,
    attachRelay: { connected: relayConnected, ops: relayOps, rewind: relayRewind },
    note,
  };
}

// ---------- 插件注入消息的标签（pi-plugins `notifyTag`，语法已冻结） ----------
//
// PLAN §6.5：插件注入的消息一律以 `【pi:<source>[:<kind>]】` 开头（如 `【pi:handoff:kickoff】`），
// 用户手敲的消息没有标签。标签内**只有一个冒号分隔符**、token 只允许小写字母/数字/`.-_`：
// 手敲的 `【注意】`、`【pi:】`、大小写混写的都不算（否则会把用户正文当系统条收起来）。
// 标签后面的正文（kickoff 的 `# <goal>`）原样保留，由渲染端决定要不要展开。

export const NOTIFY_TAG_RE = /^\s*【pi:([a-z0-9][a-z0-9._-]*)(?::([a-z0-9][a-z0-9._-]*))?】/;

/**
 * 消息正文开头的插件标签。
 * @param {unknown} text
 * @returns {{tag:string, source:string, kind:string|null, body:string}|null}
 */
export function notifyTagOf(text) {
  const raw = typeof text === "string" ? text : "";
  const m = NOTIFY_TAG_RE.exec(raw);
  if (!m) return null;
  const source = m[1];
  const kind = m[2] ?? null;
  return { tag: `【pi:${source}${kind ? `:${kind}` : ""}】`, source, kind, body: raw.slice(m[0].length).trim() };
}

// ---------- 子代理徽标 / 面板（r7-subagent-panel V1+V2） ----------

/**
 * 徽标文案（`子代理 15 个（活跃 5）`）。空会话 / 缺字段 / 旧服务端 ⇒ 空串，调用方据此隐藏徽标。
 * 口径与服务端 `GET /v1/subagents` 的 `total`/`active` 一致（前端不另算）。
 */
export function subagentBadgeText(view) {
  const total = Number(view?.total);
  if (!Number.isFinite(total) || total <= 0) return "";
  const active = Number(view?.active);
  return t("subagent.badge", { total, active: Number.isFinite(active) ? Math.max(0, active) : 0 });
}

/** 失败原因是 failed 专属行：其它状态（含 complete/stopped）即使带了字段也不显示。 */
export const SUBAGENT_FAILURE_STATE = "failed";

/** `status.json.steps[]` 的 label 可能为空：退回 agent 名，再退回短 runId。 */
function subagentRowLabel(raw) {
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (label) return label;
  const agent = typeof raw.agent === "string" ? raw.agent.trim() : "";
  if (agent) return agent;
  return shortSessionId(String(raw.runId ?? ""));
}

/** 轮次/工具数只认有限数字或纯数字字符串；null/缺失/坏值 ⇒ null（不冒充 0）。 */
function subagentCount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * 面板一行（展示文案全部在这里定，app.js 只负责画 DOM）。
 * @param {Record<string, unknown>} raw 服务端 `agents[]` 的一项
 */
export function subagentRow(raw) {
  const state = typeof raw?.state === "string" && raw.state ? raw.state : "unknown";
  const tools = subagentCount(raw?.toolCount);
  const turns = subagentCount(raw?.turnCount);
  const reason = typeof raw?.failureReason === "string" ? raw.failureReason.trim() : "";
  return {
    runId: typeof raw?.runId === "string" ? raw.runId : "",
    label: subagentRowLabel(raw ?? {}),
    agent: typeof raw?.agent === "string" ? raw.agent : "",
    state,
    durationText: formatDuration(raw?.durationMs),
    toolsText: Number.isFinite(tools) ? t("subagent.row.tools", { n: Math.max(0, tools) }) : "",
    turnsText: Number.isFinite(turns) ? t("subagent.row.turns", { n: Math.max(0, turns) }) : "",
    failure: state === SUBAGENT_FAILURE_STATE ? reason : "",
  };
}

/**
 * 子代理只读会话页的页头（`web/subagent.js` 的唯一文案来源）。行文案全部走 [subagentRow]
 * （与面板行同一口径），这里只多两件面板不需要的事：①「这一行能不能点开」（`childSessionId`）
 * ②「还活着吗」（`alive`，决定只读页要不要 2 s 轮询 history）。
 * `childSessionId` 只认非空字符串（服务端解析不到就是 `null`，客户端不猜）。
 * @param {Record<string, unknown>} agent 服务端 `agents[]` 的一项
 * @returns {{title:string, agent:string, meta:string, state:string, failed:boolean,
 *            failure:string, childSessionId:string|null, alive:boolean}}
 */
export function subagentRunHeader(agent) {
  const row = subagentRow(agent ?? {});
  return {
    title: row.label,
    agent: row.agent,
    // 与面板行的 meta 行同源同序：agent · 时长 · 工具 · 轮次
    meta: [row.agent, row.durationText, row.toolsText, row.turnsText].filter(Boolean).join(" · "),
    state: row.state,
    failed: row.state === SUBAGENT_FAILURE_STATE,
    failure: row.failure,
    childSessionId: typeof agent?.childSessionId === "string" && agent.childSessionId ? agent.childSessionId : null,
    alive: agent?.alive === true,
  };
}

/**
 * 面板视图：区分「旧服务端没有 agents 字段（无法枚举）」「空会话（暂无子代理）」「有清单」。
 * 旧服务端只回 V1 字段 ⇒ `agents` 缺失，`unavailable` 为 true，**不抛错、不把面板画空**。
 */
export function subagentPanelView(data) {
  const agents = Array.isArray(data?.agents) ? data.agents : null;
  if (!agents) return { unavailable: true, empty: false, truncated: false, rows: [] };
  const rows = agents.map(subagentRow);
  return { unavailable: false, empty: rows.length === 0, truncated: data?.truncated === true, rows };
}

// ---------- 兼容转出（消费者零改动；按名列出，便于以后逐个收口） ----------
export {
  formatDuration,
  thinkingLevelLabel,
  toolStateText,
  sessionTitle, sessionTitleFull, sessionTitleSnippet, firstUserTextFromItems, mergeTopbarRow,
  formatContextWindow,
  formatTurnSeconds,
  formatTokens,
  usageLines,
  usagePieLitCount, toolInputText,
  turnUsageText, turnAggregateUsageText, turnModelLabel, turnUsageLine, usageStatRows, statsUsageRows, hasTurnUsage, turnUsageStats, turnStatsUsageRows, usageActionTarget,
} from "./model-format.js";
export { usageContextWindow, modelIdPart, modelValueCandidates, matchModelValue, pickSessionModel, resolveDefaultModel, defaultModelOptionLabel, defaultThinkingOptionLabel, modelOptionValue, thinkingOptionValue, thinkingChipChoices } from "./model-select.js";
export { orderBlocks, groupProcessBlocks, processGroupLabel, processGroupHeaderLabel, pairTools, blocksToItems, historyToItems, subagentChildItems, liveMessageKey, mergeStreamText, planReplayText, blockIndexFromEvent, terminationNotice } from "./model-blocks.js";
export {
  menuPlacement,
  guessHome,
  displayPathLabel,
  workspaceHeader,
  draftSessionTitle,
  parseCollapsedGroups,
  toggleCollapsedGroup,
  parseProcessFolded,
  setProcessFolded,
  processFoldLabel,
  foldOpenFor,
  groupCollapsedText,
  FIRST_PAGE_LIMIT,
  lastSessionCursor,
  olderSessionsQuery,
  mergeSessionPages,
  hasOlderSessions,
  jumpDirectionAfter,
  jumpControlsVisibility,
  collapseRunVisibility,
  lastTurnItems,
  rawEntryId,
  oldestEntryId,
  mergeNewestPage,
  mergeOlderPage,
  historyPageQuery,
  HISTORY_CACHE_PREFIX,
  historyCacheKey,
  historyCacheExpired,
  FONT_SCALE_CHOICES,
  normalizeFontScale,
  fontScaleZoom,
  THEME_CHOICES,
  normalizeTheme,
  normalizeOrigin,
  speechText,
} from "./model-view.js";
export {
  compareVersionText, shouldAutoCheckUpdate, updateDecision,
  updateNoticeText,
  updateBannerView,
  releaseView,
  formatUptime,
  firstRunGuide,
  parseNativeSlash,
  nativeSlashRoute,
  slashCandidates,
  slashArgumentCandidates,
  slashCompletionAt,
  slashSourceLabel, planSlashSend, uiNotifyToastText, applyUiNotify,
  nativeHelpText,
  nativeModelListText,
} from "./model-update.js";
export { LIVENESS_STATES, liveLivenessOf, rowIsBusy, rowIsActive, sessionBadgeText, sessionRuntimeStatus, sessionRuntimeView, shellSubtitleHidden, subagentStatusView, sessionIndicator, newestUnreadIdsByWorkspace,
  greenReportIds, createRecentActivityState, commitRecentActivity, sortGroupRows, orderInteractionGroupRows,
  reconcileWorkspaceIndex, refreshWorkspaceSortState,
  PEEK_NOTE_VIEWER, PEEK_NOTE_DESKTOP, PEEK_NOTE_IDLE, PEEK_NOTE_OWNER_UNAVAILABLE } from "./model-status.js";
// dispatch-r7 W1：`session_deleted` 帧的摘行口径（`model.js` 已顶 800 行门，实现搬进叶子模块）。
export { SESSION_DELETED_NOTE, removeSessionRow } from "./model-delete.js";
export {
  workspacePreviewLimit, normalizeWorkspacePath, WORKSPACE_SORT_MODES, DEFAULT_WORKSPACE_SORT, workspaceSortModeOf,
  nextWorkspaceSortMode, workspaceSortLabel, workspaceSortShortLabel, touchRecentWorkspace, touchRecentSession,
  compareWorkspaceGroupsBy, compareWorkspaceGroups, sortWorkspaceGroups, applyFrozenWorkspaceOrder,
  workspaceIsInactive, inactiveSectionTitle, inactiveMenuLabel, inactiveWorkspaceGroups,
  RECENT_WORKSPACES_CAP, RECENT_SESSIONS_CAP, parseRecentWorkspaces, parseWorkspaceOrder, serializeWorkspaceOrder, initialWorkspaceOrder,
} from "./workspaces.js";
