// pi hub 网页端：原生 ES module（无 CDN、无框架、无构建）。
// 鉴权：cookie 会话（GET 免 CSRF，非 GET 带 x-pi-csrf）。上传与流式都走同源 /v1。
"use strict";

import { renderMarkdown } from "./markdown.js";
import { draftKeyOf, draftStorageKey, isPinned } from "./compose.js";
import {
  FIRST_PAGE_LIMIT,
  FONT_SCALE_CHOICES,
  HISTORY_CACHE_PREFIX,
  THEME_CHOICES,
  firstRunGuide,
  foldOpenFor,
  fontScaleZoom,
  formatUptime,
  groupCollapsedText,
  guessHome,
  hasOlderSessions,
  historyCacheExpired,
  historyCacheKey,
  historyPageQuery,
  historyToItems,
  lastSessionCursor,
  orderBlocks,
  matchModelValue,
  mergeNewestPage,
  mergeOlderPage,
  mergeSessionPages,
  menuPlacement,
  modelValueCandidates,
  nativeHelpText,
  nativeModelListText,
  nativeSlashRoute,
  normalizeFontScale,
  normalizeOrigin,
  normalizeTheme,
  normalizeWorkspacePath,
  oldestEntryId,
  olderSessionsQuery,
  parseCollapsedGroups,
  parseProcessFolded,
  pickSessionModel,
  processFoldLabel,
  markRatio,
  markSeekIndex,
  markWindow,
  historyAroundQuery,
  LINEAGE_CHILD_SHOW_MAX,
  NEW_BADGE_MS,
  insertSessionRow,
  lineageBadge,
  lineageChildRestText,
  lineageCrumbs,
  newRowBadge,
  notifyTagOf,
  shortSessionId,
  progressHitTest,
  progressTickMarks,
  resolveMarkItemIndex,
  releaseView,
  sessionIndicator,
  sessionTitle,
  setProcessFolded,
  shouldAutoCheckUpdate,
  shouldRelocate,
  slashCandidates,
  slashSourceLabel,
  sortWorkspaceGroups,
  speechText,
  statsUsageRows,
  subagentBadgeText,
  subagentPanelView,
  SUBAGENT_FAILURE_STATE,
  thinkingLevelLabel,
  toggleCollapsedGroup,
  toolInputText,
  toolStateText,
  turnModelLabel,
  turnTails,
  turnUsageText,
  updateBannerView,
  workspaceHeader,
  workspacePreviewLimit,
} from "./model.js";

const $ = (id) => document.getElementById(id);

/**
 * 桌面断点：必须与 style.css 里 `.drawer` 常驻侧栏的 `@media (min-width: 900px)` 一致。
 * 宽屏时抽屉是布局的一部分（CSS 里没有折叠态时强制显示），Esc 不把它关掉；
 * 折叠/展开只由顶栏 ☰ 与侧栏内按钮切换（折叠态记在 localStorage）。
 */
const WIDE_QUERY = "(min-width: 900px)";
const isWideScreen = () => window.matchMedia(WIDE_QUERY).matches;

/**
 * 桌面折叠态=图标栏宽度（对齐 DSH 的 `SIDEBAR_COLLAPSED=56`）。
 * 必须与 style.css 里的 `--sidebar-rail` 一致；主区靠 `left: var(--sidebar)` 自动跟着重排。
 */
const SIDEBAR_RAIL = 56;

const STORE_KEYS = {
  session: "pihub.session",
  cwd: "pihub.cwd",
  commands: "pihub.commands",
  /** 桌面侧栏是否收起："1" 收起，其他/缺省展开（窄屏不看这个键，抽屉语义不变）。 */
  sidebarCollapsed: "pihub.sidebarCollapsed",
  /** 抽屉里已折叠的工作区分组（JSON 数组，按 cwd 记）。 */
  collapsedGroups: "pihub.collapsedGroups",
  /** 上次自动检查更新的时间戳（24 h 一次，别每次刷新都去问 GitHub）。 */
  updateCheckedAt: "pihub.updateCheckedAt",
  /** 首次运行向导关掉过就不再自动弹（用户已经知道怎么连了）。 */
  firstRunSeen: "pihub.firstRunSeen",
  /** 设置面（X4）：字号档位与主题，跨刷新保持。 */
  fontScale: "pihub.fontScale",
  theme: "pihub.theme",
  /** 会话已读时间戳（id → epoch ms，JSON）：抽屉「完成未读」蓝点用（对齐安卓 readAt）。 */
  readAt: "pihub.readAt",
  /** 已「收起全部过程」的会话（id → 1，JSON）：顶栏 ⋯ 那一条的开关状态（见 model.js#parseProcessFolded）。 */
  processFolded: "pihub.processFolded",
  /** 执行中发送方式（r11-boot-steer 契约 B 指定的键名，不是 `pihub.*`）：`steer` 插队 / `followUp` 排队。 */
  streamingSendMode: "pi-hub.streamingSendMode",
};
/** sessionStorage：上次是否已登录（只为决定首帧画哪屏）。 */
const AUTHED_KEY = "pihub.authed";
const COMMAND_TTL_MS = 5 * 60 * 1000;
const IMAGE_MAX_EDGE = 1568;
const IMAGE_QUALITY = 0.82;

// 跨端统一值（单一真源 .pi/plans/cross-platform/INTERACTION-SPEC.md X2/X3；与安卓同值）：
//   SSE 心跳判死 75s、探活 15s、断线续租 30s、流式增量渲染节流 80ms。
const FRAME_SILENCE_MS = 75_000;
const FRAME_CHECK_MS = 15_000;
const LEASE_INTERVAL_MS = 30_000;
const DELTA_FLUSH_MS = 80;
// X1 长按阈值（与安卓 Compose `combinedClickable` 默认 400ms 同值；INTERACTION-SPEC X1）。
const LONG_PRESS_MS = 400;
// 历史分页（X5）：首屏/每页的原始消息条数、本地缓存上限与保留期。
const HISTORY_PAGE_SIZE = 60;
/**
 * 上翻自动加载阈值（px）：`#messages.scrollTop` 掉进这一屏就从上面 prepend 一页
 * （PLAN r5 §0.2-S2：网页原来只有常驻按钮、翻到头也不自动拉）。到底后 `historyHasMore=false` 自己停。
 */
const OLDER_SCROLL_THRESHOLD_PX = 600;
const HISTORY_CACHE_MAX = 300;
const HISTORY_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const state = {
  csrf: null,
  /** 会话已读时间戳（id → ms）。只存本机 localStorage：跨设备不一致可接受（服务端没有已读口径）。 */
  readAt: {},
  /** 已「收起全部过程」的会话（id → 1）：思考块 / 工具卡一律收起，流式新块也不重开。 */
  processFolded: {},
  sessions: [],
  /** 服务端全量会话数（`/v1/sessions.total`）；`sessionTruncated` 见下。 */
  sessionTotal: 0,
  /** 已载入窗口之外还有会话 ⇒ 抽屉底部显示「加载更早」。 */
  sessionTruncated: false,
  /** 正在翻页（防连点）。 */
  sessionsLoadingOlder: false,
  /** 当前会话已载入的原始历史消息（升序）：缓存/分页都以它为准，渲染时再转 items。 */
  historyRaw: [],
  /** 服务端全量历史条数（`/history.total`）：判断还有没有更早的一页。 */
  historyTotal: 0,
  /** 下一次「加载更早」的 before 游标（最旧一条的 entryId）；null = 老消息没 id，退回全量。 */
  historyNextBefore: null,
  /** 是否还有更早历史未载入。 */
  historyHasMore: false,
  /** 正在加载更早一页（防连点）。 */
  historyLoadingOlder: false,
  /**
   * 会话**全局**检查点（`GET /v1/sessions/:id/marks`）：右侧进度条刻度的唯一真源。
   * 与「已加载多少页」无关；拉不到就留空并隐藏整条刻度，**绝不**退回用 `state.items` 自算。
   */
  marks: [],
  /** `/marks` 的 `truncated`：会话超扫描窗口 ⇒ 旧刻度缺失（界面要标注）。 */
  marksTruncated: false,
  marksLoading: false,
  marksPending: false,
  sessionId: null,
  session: null,
  items: [],
  /**
   * live 条目的身份索引：`L<turnIndex>:<messageIndex>` → item。
   * 身份是一条 **message**（服务端三元组），不是「最后一条还在 streaming 的 assistant」；
   * `L` 前缀把 live 键与历史项隔开（byKey 只装 live 项，不会和历史项撞键误合并）。
   */
  byKey: new Map(),
  /** 会话级工具卡：`tool_use.id` ↔ `tool_result.toolCallId`（tool_call/tool_start/tool_end 落到同一张卡）。 */
  cardByCallId: new Map(),
  stream: null,
  models: [],
  levels: [],
  level: null,
  streaming: false,
  /** 执行中发送方式（r11 契约 B）：`steer` = 立即插队（默认），`followUp` = 等这轮说完（显式切换）。 */
  streamingSendMode: "steer",
  images: [],
  docs: [],
  stats: null,
  usage: null,
  /** `/v1/workspaces` 的服务端汇总（组头数字与组序的单一来源；拉不到时为空数组）。 */
  workspaces: [],
  /**
   * registry 的 live 会话快照（`/v1/sessions?live=1`）：折叠组头的活跃绿点用它判，
   * 不能用已载入列表行 —— 首屏只载 40 行，活会话可能落在窗口外。
   */
  liveSessions: [],
  /**
   * 当前会话在抽屉里还没有行（刚建的空会话被 `hide_empty=1` 藏了）：
   * 发出第一条消息后重拉一次列表，让这一行出现（否则新会话永远不在抽屉里）。
   */
  sessionRowMissing: false,
  /**
   * `session_added` 进来的「刚出现」行（id → 徽标过期时间戳 ms）：抽屉里挂 `new` 徽标 30s
   * （`NEW_BADGE_MS`）。只是内存态，刷新即消失。
   */
  newRows: new Map(),
  /** 抽屉里展开了子会话清单的行（id → 1）。点「⇄ 交棒给 N」就地展开，不跳页。 */
  expandedLineage: new Set(),
  search: "",
  pinned: true,
  /**
   * 本次浏览已「显示全部」的工作区（W1）。**只是内存态**：刷新/重开页面回到截断态，
   * 因为安卓那边「查看全部」是导航二级页，网页没有这条路由，就地展开是等价物（WEB-AUDIT P1-2）。
   */
  expandedGroups: new Set(),
  /** 上一次 scroll 事件的 scrollTop：用来区分「用户主动上滑」和「内容变长」。 */
  lastScrollTop: 0,
  /** 输入框当前对应的草稿键（会话 id / `n:<cwd>`）：切会话时换副本，发送成功后清掉。 */
  draftKey: "",
  /** 桌面侧栏折叠态（跨刷新保持）；窄屏忽略。 */
  sidebarCollapsed: false,
  /** 抽屉里已折叠的工作区 cwd 列表（跨刷新保持）。 */
  collapsedGroups: [],
  // SSE 游标：已应用的最大 seq。首连(since=0)时回放都是历史，discard 到 `live` 边界为止。
  lastSeq: 0,
  /** 服务端的 seq 命名空间（`live` 帧的 `epoch` = 进程 + 会话对象）：变了就把游标归零。 */
  epoch: null,
  awaitLive: true,
  reconnectTimer: null,
  /** 最近一帧（含 heartbeat/注释以外的 data 帧）到达时间：心跳判死用。 */
  lastFrameAt: 0,
  /** 心跳探活定时器（每 FRAME_CHECK_MS 检查一次）。 */
  frameWatchdog: null,
  /** 断线期间的 /lease 续租定时器与目标会话。 */
  leaseTimer: null,
  leaseSessionId: null,
  commands: null,
  slash: { open: false, items: [], active: 0, from: -1, to: -1 },
};

function store(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch {
    // 隐私模式下 localStorage 可能不可写：会话记忆丢失不算错误
  }
  return null;
}

function unstore(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // 同上：删不掉就当没存过
  }
}

// ---------- 输入框草稿（F7：按会话/窗口隔离） ----------
// 键由 compose.draftKeyOf 决定：会话=会话 id，还没建会话的新窗口=`n:<cwd>`。
// 隐私模式（localStorage 抛异常）下 store/unstore 静默失败 ⇒ 退化成「刷新即丢」，不是错误。

function saveDraft(key, text) {
  if (!key) return;
  if (text) store(draftStorageKey(key), text);
  else unstore(draftStorageKey(key));
}

function loadDraft(key) {
  return (key && store(draftStorageKey(key))) || "";
}

/**
 * 换草稿副本：先把当前键的输入落盘，再从 localStorage 载入新键。
 * 切会话 / 开新会话窗口都走这里，所以旧会话的字不会串到新会话里。
 */
function switchDraft(nextKey) {
  const input = $("prompt");
  const previous = state.draftKey;
  const text = input.value;
  if (previous && previous !== nextKey) saveDraft(previous, text);
  state.draftKey = nextKey;
  let next = loadDraft(nextKey);
  // 同一份新会话缓冲的“搬家”：还没选工作区（`n:`）时先打的字，选好 cwd 后要跟着进 `n:<cwd>`，
  // 否则用户「先打字、再点仓库组的 ＋」时会整段字看着没了。会话 ↔ 窗口之间从不搬。
  if (!next && text && previous === draftKeyOf(null, "") && nextKey.startsWith("n:")) {
    next = text;
    saveDraft(nextKey, text);
  }
  if (input.value !== next) input.value = next;
  hideSlash();
  autosize();
}

class ApiError extends Error {
  constructor(status, code, message, hint) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.code = code;
    // 403 门禁那种「得去电脑上做一步」的提示（本轮：unsupported_native_command 的中文 hint）
    this.hint = hint;
  }
}

async function request(path, { method = "GET", body, raw = false, contentType } = {}) {
  const headers = {};
  const opts = { method, credentials: "same-origin", headers };
  if (body !== undefined && body !== null) {
    if (raw) {
      opts.body = body;
      if (contentType) headers["content-type"] = contentType;
    } else {
      headers["content-type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
  }
  if (method !== "GET" && method !== "HEAD" && state.csrf) headers["x-pi-csrf"] = state.csrf;
  const res = await fetch(path, opts);
  const text = await res.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      payload?.error?.code ?? null,
      payload?.error?.message ?? `HTTP ${res.status}`,
      payload?.error?.hint ?? null,
    );
  }
  return payload;
}

/** CSRF 过期/会话重建时刷新一次再重试（其余错误原样抛）。 */
async function api(path, options = {}) {
  try {
    return await request(path, options);
  } catch (err) {
    if (err instanceof ApiError && err.code === "csrf") {
      await loadCsrf();
      return await request(path, options);
    }
    throw err;
  }
}

// ---------- markdown（渲染器在 web/markdown.js，node 可直接单测） ----------

// ---------- 会话列表 ----------

function formatTime(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * 会话行标题：`name || preview` 的首行，没有标题退回短 id。
 * handoff 建出来的会话 preview 就是 kickoff 正文（`【pi:handoff:kickoff】 # <goal>`）：
 * 标签当标题读不出任何信息，取标签后面的目标行（`# <goal>`）；手敲消息原样。
 */
function rowTitle(row) {
  const raw = String(row?.name || row?.preview || "").trim();
  if (!raw) return shortSessionId(row?.id);
  const tag = notifyTagOf(raw);
  return ((tag ? tag.body : raw).split("\n")[0] || raw).trim();
}

/** 会话行的短标签（血缘徽标 / 交棒 toast 共用）：`rowTitle` 截到 20 字。 */
function rowLabel(id, row = null) {
  const found = row ?? state.sessions.find((r) => r.id === id) ?? null;
  return rowTitle(found ?? { id }).slice(0, 20);
}

/**
 * 会话 → 工作区分组（W2）：分组键是**归一化 cwd**（与 `src/workspaces.mjs:20-36` 同一套 POSIX 折叠），
 * 组序交给 model.js 的 `sortWorkspaceGroups`：`sessions` 降序 → `live` 降序 → `lastUsedAt` 降序 → `path` 升序。
 * 组头数字只用服务端 `/v1/workspaces.sessions`（磁盘行数口径）；接口不可达时 `sessions: null`，
 * 渲染端退回本地行数，**绝不**把 `sessions + live` 相加（同一 live 会话在两个计数器里各算一次，WEB-AUDIT P1-1）。
 * @param {Array<any>} sessions `/v1/sessions` 的行
 * @param {Array<any>} [workspaces] `/v1/workspaces.workspaces`（不可达时为空数组）
 */
function groupSessions(sessions, workspaces = []) {
  const byPath = new Map();
  for (const s of sessions) {
    // 「未分类」组用空串当键：没有 cwd 的会话不知道属于哪个工作区（与服务端 `normalizeWorkspacePath` 的丢弃口径同源）
    const path = normalizeWorkspacePath(s.cwd);
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push(s);
  }
  const server = new Map((workspaces ?? []).map((w) => [normalizeWorkspacePath(w?.path), w]));
  const groups = [...byPath.entries()].map(([path, rows]) => {
    const stat = server.get(path) ?? null;
    const newest = rows.reduce((max, row) => Math.max(max, Date.parse(row.updatedAt) || 0), 0);
    return {
      path,
      // 组头/新建会话用的 cwd：未分类组是空串，`workspaceHeader("")` 会给占位文案
      cwd: path,
      rows: rows.slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
      sessions: stat && Number.isFinite(Number(stat.sessions)) ? Number(stat.sessions) : null,
      live: stat && Number.isFinite(Number(stat.live)) ? Number(stat.live) : null,
      lastUsedAt: stat?.lastUsedAt ?? (newest ? new Date(newest).toISOString() : null),
    };
  });
  return sortWorkspaceGroups(groups);
}

/** 当前会话所在工作区（归一化后）；没有会话/没有 cwd 返回 ""（「未分类」组永远不是 active）。 */
function activeWorkspacePath() {
  const row = state.sessions.find((s) => s.id === state.sessionId);
  return normalizeWorkspacePath(row?.cwd ?? state.session?.cwd ?? "");
}

/**
 * 会话列表分页（lane A/C）：首屏 `FIRST_PAGE_LIMIT`（40 行，慢网下小响应），服务端回 `{sessions,total,truncated}`；
 * `older=true` 用已载入最后一行的 `updatedAt` 当 `before` 游标，追加更早一页。
 * 服务端 total 是全局数（不受 limit/before 影响），所以「还有更早」由 total 判定，
 * 不用「返回条数 < limit」去猜（那会把最后一页误判成还有）。
 * 工作区汇总（W2）与首屏会话**同一个 Promise.all**：两请求共享服务端 3s 扫描缓存，
 * 增量 < 2 ms（WEB-AUDIT 5-W6）；拉不到就 `.catch(() => null)` 降级，不挡聊天。
 */
async function loadSessions({ older = false } = {}) {
  if (older && state.sessionsLoadingOlder) return;
  if (older) state.sessionsLoadingOlder = true;
  try {
    const query = older
      ? olderSessionsQuery(lastSessionCursor(state.sessions), 200, { hideEmpty: true })
      : olderSessionsQuery(null, FIRST_PAGE_LIMIT, { hideEmpty: true });
    const [data, workspaceData, liveData] = await Promise.all([
      api(query),
      // 组头会话数必须与列表同一口径（都不含空会话），否则会出现「有 N 个会话」却列不出一行的组
      older ? null : api("/v1/workspaces?limit=2000&hide_empty=1").catch(() => null),
      api("/v1/sessions?live=1").catch(() => null),
    ]);
    const incoming = data?.sessions ?? [];
    seedReadAt(incoming);
    if (!older) {
      state.sessions = incoming;
      state.workspaces = Array.isArray(workspaceData?.workspaces) ? workspaceData.workspaces : [];
    } else {
      const before = state.sessions.length;
      state.sessions = mergeSessionPages(state.sessions, incoming);
      // 游标卡住（返回的行都已载入）时停掉翻页，避免连点打同一页
      if (state.sessions.length === before) state.sessionTruncated = false;
    }
    if (Array.isArray(liveData?.sessions)) state.liveSessions = liveData.sessions;
    state.sessionTotal = Number.isFinite(Number(data?.total)) ? Number(data.total) : state.sessions.length;
    if (typeof data?.truncated === "boolean") state.sessionTruncated = data.truncated;
    renderDrawer();
  } finally {
    if (older) state.sessionsLoadingOlder = false;
  }
}

/**
 * 抽屉头右端的「刷新会话列表」（会话 + 工作区，`loadSessions` 一次拉全部）。
 *
 * 为什么需要手动刷新：网页没有列表轮询，服务端 `session_added` 只为 hub 自己创建的会话广播
 * ⇒ 在 TUI 里新建的会话要等下一次打开抽屉/刷新页面才出现（PLAN F6）。本轮只给手动按钮，
 * 推送/轮询留给 P2（服务端改动不在本 lane）。注意 `hide_empty=1`：一条消息都没有的新会话
 * 刷新也不会列出来，这是既定口径，不是 bug（PLAN F7）。
 *
 * `loadSessions()` 末尾会 `renderDrawer()` 重建整个列表（`scrollTop` 归 0、搜索词来自 `state.search`）。
 * 刷新是「原地更新」：搜索词和滚动位置都必须原样保留，否则用户视野被顶到顶部 = 刷新不可用。
 */
async function refreshSessionList() {
  const btn = $("btn-refresh");
  if (!btn || btn.disabled) return;
  const search = $("session-search");
  const searchValue = search ? search.value : state.search;
  const list = $("session-list");
  const scrollTop = list ? list.scrollTop : 0;
  // 先同步搜索态再拉列表：否则将来若是程序化改框，会出现「列表按旧词过滤、框显示新词」的一帧
  // （R-REVIEW P2-3）。正常 input 事件下两者已同步，这一步是幂等的。
  if (search) search.value = searchValue;
  state.search = searchValue;
  btn.disabled = true;
  btn.classList.add("spinning");
  try {
    await loadSessions();
    // renderDrawer 按 state.search 重建了列表：滚动位置在这里贴回去（镜头被顶到顶部 = 刷新不可用）
    if (list) list.scrollTop = scrollTop;
  } catch (err) {
    toast(`刷新失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.classList.remove("spinning");
  }
}

/** 已读时间戳表：localStorage JSON；坏值/隐私模式一律当空表（不影响聊天）。 */
function loadReadAt() {
  try {
    const raw = JSON.parse(store(STORE_KEYS.readAt) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function saveReadAt() {
  try {
    store(STORE_KEYS.readAt, JSON.stringify(state.readAt));
  } catch {
    // 隐私模式/配额满：已读标记失效只是多点几个未读点，不挡使用
  }
}

/** 标记一条会话为已读（打开会话、或它当前可见时链路有新事件）。 */
function markRead(id) {
  if (!id) return;
  state.readAt[id] = Date.now();
  saveReadAt();
}

/** 当前会话是否处于「全部过程已收起」状态。 */
function processFoldedNow() {
  return Boolean(state.sessionId && state.processFolded[state.sessionId]);
}

/** 落 localStorage + 重算菜单文案 + 按新状态重贴每一条的折叠态。 */
function applyProcessFolded(folded) {
  state.processFolded = setProcessFolded(state.processFolded, state.sessionId, folded);
  store(STORE_KEYS.processFolded, JSON.stringify(state.processFolded));
  syncProcessFoldLabel();
  // 只重贴 assistant 项（思考块 / 工具卡的 open 由 patchBlock 根据新状态改写）；不重建 DOM，不碰 scrollTop
  for (const item of state.items ?? []) if (item.role === "assistant" && item.refs) patchItem(item);
}

/** 顶栏 ⋯ 那一条「收起/展开全部过程」的文案：纯函数 processFoldLabel 留在 model.js 可单测。 */
function syncProcessFoldLabel() {
  const btn = $("btn-process-fold");
  if (btn) btn.textContent = processFoldLabel(processFoldedNow());
}

/**
 * 首次载入的会话行当作「已看过」：没有这步的话，第一次打开网页时所有历史会话
 * 都会因为 readAt 缺省（0）而显示未读蓝点 —— 未读只应该表示「载入之后又更新了」。
 */
function seedReadAt(rows) {
  const now = Date.now();
  let changed = false;
  for (const row of rows ?? []) {
    if (!row?.id || state.readAt[row.id]) continue;
    state.readAt[row.id] = now;
    changed = true;
  }
  if (changed) saveReadAt();
}

/** 当前会话还在眼前时收到新内容 ⇒ 持续刷新已读时间戳（后台标签页不算，否则「未读」永远不亮）。 */
let readRefreshTimer = null;
function noteCurrentRead() {
  if (!state.sessionId || document.visibilityState === "hidden") return;
  markRead(state.sessionId);
  clearTimeout(readRefreshTimer);
  readRefreshTimer = setTimeout(() => renderDrawer(), 400);
}

/**
 * 组里有没有活跃会话（组头绿点用）：live 进程 / 续行中 / 当前会话正在生成。
 * 当前会话的 streaming 是内存态（比 `/v1/sessions` 快照新），所以单独判它。
 */
function groupHasActive(group) {
  if (!group.cwd) return false;
  if (state.liveSessions.some((row) => normalizeWorkspacePath(row.cwd) === group.cwd)) return true;
  return group.rows.some((row) =>
    row.id === state.sessionId ? state.streaming || row.live === true : Boolean(row.live) || row.lastStatus === "running",
  );
}

/**
 * 给 `session_added` 插入的行挂 `new` 徽标（`NEW_BADGE_MS` = 30s）：
 * 记过期时间戳（调用方随即 renderDrawer 显示徽标）→ 到期再重画一次把徽标摘掉
 * （只重画抽屉，不碰 `#messages` 与滚动位置）。
 */
function markNewRow(id) {
  state.newRows.set(id, Date.now() + NEW_BADGE_MS);
  setTimeout(() => {
    const expiresAt = state.newRows.get(id);
    if (expiresAt === undefined) return;
    if (newRowBadge(expiresAt)) return;
    state.newRows.delete(id);
    renderDrawer();
  }, NEW_BADGE_MS + 50);
}

/**
 * 抽屉行的血缘徽标（r6-compat lane C-W；契约 `.pi/plans/r6-compat/PLAN.md` §3.1）。
 * 文案一律由 `model.js#lineageBadge` 定（单测在 test/web-model.mjs），这里只造 DOM + 点击：
 * - 父徽标（`⇄ 交棒自 <父>` / `⑂ 派生自 <父>`，pi 头的边带「（TUI）」）⇒ 点它切到父会话；
 * - 子徽标（`⇄ 交棒给 N` / `⑂ 派生出 N`）⇒ 点它就地展开子会话清单（≤5 条 + 「还有 N 个」）；
 * - 没有血缘的行返回 null：不画空行、也不画占位。
 * @param {any} row `/v1/sessions` 行（含嵌套 `lineage`）
 * @returns {HTMLElement|null}
 */
function buildLineageLine(row) {
  // 子边的 `relation` 契约里不单给：父会话行（自己没有父边）按子行的关系取，问不到再兜底 fork
  const childRelationOf = (id) => state.sessions.find((r) => r.id === id)?.lineage?.relation ?? null;
  const badge = lineageBadge(row.lineage, { childRelationOf });
  if (!badge) return null;
  const wrap = document.createElement("div");
  wrap.className = "session-lineage";
  if (badge.parent) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "lineage-chip" + (badge.parent.tui ? " tui" : "");
    chip.dataset.act = "lineage-parent";
    chip.dataset.lineageId = badge.parent.id;
    chip.textContent = badge.parent.text;
    chip.title = `打开父会话 ${badge.parent.id}`;
    chip.addEventListener("click", (event) => {
      event.stopPropagation();
      openSession(badge.parent.id);
    });
    wrap.append(chip);
  }
  if (badge.children) {
    const open = state.expandedLineage.has(row.id);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "lineage-chip children";
    chip.dataset.act = "lineage-children";
    chip.dataset.lineageId = row.id;
    chip.textContent = `${badge.children.text} ${open ? "▴" : "▾"}`;
    chip.setAttribute("aria-expanded", String(open));
    chip.title = open ? "收起子会话清单" : "展开子会话清单";
    chip.addEventListener("click", (event) => {
      event.stopPropagation();
      if (open) state.expandedLineage.delete(row.id);
      else state.expandedLineage.add(row.id);
      renderDrawer();
    });
    wrap.append(chip);
    if (open) {
      const list = document.createElement("div");
      list.className = "lineage-children";
      const shown = badge.children.ids.slice(0, LINEAGE_CHILD_SHOW_MAX);
      for (const childId of shown) {
        const link = document.createElement("button");
        link.type = "button";
        link.className = "lineage-child";
        link.dataset.lineageId = childId;
        link.textContent = rowLabel(childId);
        link.title = `打开子会话 ${childId}`;
        link.addEventListener("click", (event) => {
          event.stopPropagation();
          openSession(childId);
        });
        list.append(link);
      }
      const rest = lineageChildRestText(shown.length, badge.children.count);
      if (rest) {
        const more = document.createElement("span");
        more.className = "lineage-rest";
        more.textContent = rest;
        list.append(more);
      }
      wrap.append(list);
    }
  }
  return wrap;
}

function renderDrawer() {
  const list = $("session-list");
  list.textContent = "";
  const needle = state.search.trim().toLowerCase();
  const filtered = needle
    ? state.sessions.filter((s) =>
        [s.name, s.preview, s.cwd].filter(Boolean).some((v) => String(v).toLowerCase().includes(needle)),
      )
    : state.sessions;

  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = needle ? "没有匹配的会话" : "还没有会话，下面新建一个";
    list.append(empty);
  }

  let groupIndex = 0;
  // home 从 cwd 里认（对齐安卓 guessHome）：网页拿不到服务端 home，认不出来就按原路径画
  const home = guessHome(state.sessions.map((s) => s.cwd));
  // W1：搜索态不截断（对齐安卓 `searchQuery.isBlank()` 的反面）；
  // `state.expandedGroups` 是内存态，刷新页面回到截断态（与安卓导航式二级页的差异见 WEB-AUDIT P1-2）。
  const searching = Boolean(needle);
  const activePath = activeWorkspacePath();
  for (const group of groupSessions(filtered, state.workspaces)) {
    // 分组头可折叠（R8-F3）：状态按 cwd 存 localStorage，刷新后保持；「未分类」组同权
    // （它的 cwd 是空串，`workspaceHeader("")` 给「(未知工作区)」占位文案）。
    const rowsId = `group-rows-${(groupIndex += 1)}`;
    const groupLabel = group.cwd || "未分类";
    // 组头数字口径 = 服务端 `sessions`（磁盘行数）；接口不可达才退回本地行数。
    // 两者不混用、不相加（`sessions + live` 会双计在跑的已落盘会话）。
    const groupTotal = group.sessions ?? group.rows.length;
    const { name: groupName, path: groupPath } = workspaceHeader(group.cwd, home);
    const head = document.createElement("div");
    head.className = "group-title";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "group-toggle";
    toggle.dataset.cwd = group.cwd;
    toggle.setAttribute("aria-controls", rowsId);
    const cwd = document.createElement("span");
    cwd.className = "cwd";
    // 组头文案 = 名称 + `~` 缩写路径（对齐安卓 WorkspaceHeader）；以前是整条绝对路径大写
    cwd.textContent = groupName;
    cwd.title = groupLabel;
    const path = document.createElement("span");
    path.className = "cwd-path";
    path.textContent = groupPath;
    path.title = groupLabel;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = groupCollapsedText(groupTotal);
    // 折叠组的活跃标识（用户反馈）：组里只要有 live / 正在生成的会话，就在组头留一个绿点，
    // 否则整个工作区收起后完全看不出「里面有东西在跑」。展开态也显示（同一份判据，不另算）。
    const activeDot = document.createElement("span");
    activeDot.className = "group-live";
    activeDot.hidden = !groupHasActive(group);
    activeDot.title = "该工作区有活跃会话";
    activeDot.setAttribute("aria-label", "该工作区有活跃会话");
    toggle.append(cwd, path, count, activeDot);
    // 同一仓库直接开新会话：不再弹「再选一次工作区」的表单（目标 cwd 已知）
    const add = document.createElement("button");
    add.type = "button";
    add.className = "group-new";
    add.textContent = "＋";
    add.title = `在 ${groupLabel} 新建会话`;
    add.setAttribute("aria-label", `在 ${groupLabel} 新建会话`);
    add.addEventListener("click", (event) => {
      event.stopPropagation();
      newSessionIn(group.cwd);
    });
    // 工作区组头 ⋮（对齐安卓工作区长按菜单）：复用 openMenuAt(anchor) 定点定位
    const more = document.createElement("button");
    more.type = "button";
    more.className = "group-more";
    more.textContent = "⋮";
    more.dataset.cwd = group.cwd;
    more.title = `${groupName} 更多操作`;
    more.setAttribute("aria-label", `${groupName} 更多操作`);
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleGroupMenu(more);
    });
    head.append(toggle, add, more);
    list.append(head);

    const rows = document.createElement("div");
    rows.className = "session-group";
    rows.id = rowsId;
    const applyCollapsed = (collapsed) => {
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
      toggle.title = collapsed ? `展开 ${groupLabel}（${groupCollapsedText(groupTotal)}）` : `折叠 ${groupLabel}`;
      rows.hidden = collapsed;
    };
    applyCollapsed(state.collapsedGroups.includes(group.cwd));
    toggle.addEventListener("click", () => {
      state.collapsedGroups = toggleCollapsedGroup(state.collapsedGroups, group.cwd);
      store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups));
      applyCollapsed(state.collapsedGroups.includes(group.cwd));
    });
    list.append(rows);

    // 预览分档（W1）：`total` 用本地 rows.length（本组实际能显示的行），与服务端的组头总数不是一个口径；
    // active = 当前会话就在这一组（「未分类」组永远不是 active，对齐安卓 `isNotBlank()` 短路）。
    const active = Boolean(group.cwd) && group.cwd === activePath;
    const limit = state.expandedGroups.has(group.cwd)
      ? Infinity
      : workspacePreviewLimit(group.rows.length, active);
    const truncated = !searching && group.rows.length > limit;
    const shown = truncated ? group.rows.slice(0, limit) : group.rows;

    for (const row of shown) {
      const marks = sessionIndicator(row, {
        readAtMs: state.readAt[row.id] ?? 0,
        isCurrent: row.id === state.sessionId,
      });
      const item = document.createElement("div");
      item.className =
        "session-item" +
        (row.id === state.sessionId ? " active" : "") +
        (marks.unread ? " unread" : "");
      // 状态点（对齐安卓抽屉三态）：进行中=绿脉冲、完成未读=蓝点；都没有就不占位
      const mark = document.createElement("span");
      mark.className = "session-mark" + (marks.streaming ? " streaming" : "");
      mark.hidden = !marks.streaming && !marks.unread;
      mark.title = marks.streaming ? "正在生成" : "有未读更新";
      mark.setAttribute("aria-label", mark.title);
      const body = document.createElement("div");
      body.className = "session-body";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = rowTitle(row);
      const line = document.createElement("div");
      line.className = "line";
      const badge = document.createElement("span");
      badge.className = "badge" + (row.live ? " live" : "");
      badge.textContent = marks.streaming ? "生成中" : row.live ? "运行中" : formatTime(row.updatedAt);
      line.append(badge, document.createTextNode(` ${row.preview || ""}`));
      // `session_added` 刚插进来的行：挂 `new` 徽标 30s（`NEW_BADGE_MS`，过期由定时器重画）
      if (newRowBadge(state.newRows.get(row.id))) {
        const fresh = document.createElement("span");
        fresh.className = "badge new";
        fresh.textContent = "new";
        fresh.title = "刚刚出现的新会话";
        line.append(document.createTextNode(" "), fresh);
      }
      body.append(name, line);
      const lineageLine = buildLineageLine(row);
      if (lineageLine) body.append(lineageLine);
      // 会话行 ⋮（W3）：stopPropagation，点它不触发打开会话
      const rowMore = document.createElement("button");
      rowMore.type = "button";
      rowMore.className = "session-more";
      rowMore.textContent = "⋮";
      rowMore.title = `${name.textContent} 更多操作`;
      rowMore.setAttribute("aria-label", rowMore.title);
      rowMore.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleSessionMenu(rowMore, row.id);
      });
      item.append(mark, body, rowMore);
      item.addEventListener("click", () => openSession(row.id));
      rows.append(item);
    }

    if (truncated) {
      // 被截断的组尾部一个入口：点开就地展开**本组**（内存态），其它组仍然截断
      const all = document.createElement("button");
      all.type = "button";
      all.className = "show-all";
      all.textContent = `显示全部 ${group.rows.length} 个会话`;
      all.addEventListener("click", () => {
        state.expandedGroups.add(group.cwd);
        renderDrawer();
      });
      rows.append(all);
    }
  }

  const datalist = $("cwd-options");
  datalist.textContent = "";
  for (const cwd of [...new Set(state.sessions.map((s) => s.cwd).filter(Boolean))]) {
    const option = document.createElement("option");
    option.value = cwd;
    datalist.append(option);
  }

  // 列表被截断时的可见提示 + 「加载更早」入口（不依赖搜索结果，搜索时隐藏避免误导）
  const older = $("btn-load-older");
  if (older) {
    const more = !needle && hasOlderSessions(state.sessionTotal, state.sessions.length);
    older.hidden = !more;
    older.disabled = state.sessionsLoadingOlder;
    older.textContent = state.sessionsLoadingOlder
      ? "加载中…"
      : `加载更早（${state.sessions.length}/${state.sessionTotal}）`;
  }
  // 行集变了 ⇒ 面包屑可能补齐了更上层祖先（父会话行刚载入）
  renderSessionCrumbs();
}

// ---------- 消息渲染 ----------

function lastAssistant() {
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    if (state.items[i].role === "assistant") return state.items[i];
  }
  return null;
}

/** live 条目的身份 = 一条 message：`turnIndex:messageIndex`（服务端给的三元组）；缺三元组返回 null。 */
function liveKey(ev) {
  const turnIndex = Number(ev?.turnIndex);
  const messageIndex = Number(ev?.messageIndex);
  return Number.isFinite(turnIndex) && Number.isFinite(messageIndex) ? `L${turnIndex}:${messageIndex}` : null;
}

/**
 * 取这条事件所属的 assistant 条目：按 message 身份查 `state.byKey`，没有就新建一条。
 * **不再**复用「最后一条 streaming 的 assistant」：那样工具事件之后到达的 thinking
 * 会被并进上一条消息（R3 的根因之一），两条连续 assistant message 也会被合成一条。
 */
function ensureAssistant(ev) {
  const key = liveKey(ev);
  if (key) {
    const hit = state.byKey.get(key);
    if (hit) return hit;
  } else {
    // 老服务端不带三元组：只能挂到最后一条 assistant 上（新服务端不会走这条路）
    const last = lastAssistant();
    if (last) return last;
  }
  const item = {
    role: "assistant",
    key,
    blocks: [],
    text: "",
    thinking: "",
    streaming: true,
    usage: null,
    model: null,
    // live 项由 SSE 追加，不在 historyRaw 里；历史 prepend 重画时必须原样保留。
    live: true,
    ts: Date.now(),
    el: null,
    refs: null,
  };
  if (key) state.byKey.set(key, item);
  state.items.push(item);
  appendItemEl(item);
  return item;
}

/**
 * 在 item.blocks 里 upsert 一个文本块（思考/正文）：同一 `kind:index` 只有一块。
 * `index` = 服务端给的 `blockIndex`；缺了就追加到该 kind 已有的块数之后（不编位置，只保到达序）。
 */
function upsertTextBlock(item, kind, blockIndex, text, { append = false } = {}) {
  const index = Number.isFinite(blockIndex) ? blockIndex : item.blocks.filter((b) => b.kind === kind).length;
  const key = `${kind}:${index}`;
  let block = item.blocks.find((b) => b.key === key);
  if (!block) {
    block = { kind, index, seq: item.blocks.length, key, text: "" };
    item.blocks.push(block);
  }
  block.text = append ? block.text + text : text;
  return block;
}

/**
 * 思考/正文类事件 → 这条 message 的条目 + 对应块的一次写入。
 * `append=true` 是流式增量，否则是收尾的整段文本；返回 item 供调用方节流/立即渲染。
 */
function textEvent(ev, kind, value, append = false) {
  const item = ensureAssistant(ev);
  upsertTextBlock(item, kind, ev.blockIndex, value ?? "", { append });
  return item;
}

/**
 * 定稿整段文本写回对应块。**只在同类最多一块时**写：一条 message 有多块同类型内容时
 * 定稿文本是它们的聚合串，塞进最后一块会渲染出重复正文，增量已经是对的，就不覆盖。
 */
function syncFinalText(item, kind, text) {
  if (text === undefined) return;
  if (item.blocks.filter((b) => b.kind === kind).length > 1) return;
  setKindText(item, kind, text);
}

/** 定稿后的整条 message：正文/思考写回各自块，收尾标记由调用方置。 */
function finalizeMessage(item, ev) {
  syncFinalText(item, "text", ev.text);
  syncFinalText(item, "thinking", ev.thinking);
  return item;
}

/** 定稿帧的整段文本写回该 kind 的最后一块；没有块（回放/attach 只给定稿）才新建。 */
function setKindText(item, kind, text) {
  const value = String(text ?? "");
  const same = item.blocks.filter((b) => b.kind === kind);
  if (same.length) {
    same[same.length - 1].text = value;
    return;
  }
  if (!value) return; // 没有内容就不建空块
  upsertTextBlock(item, kind, kind === "thinking" ? 0 : 1, value);
}

/**
 * 程序化改 `details.open` 也会派发 toggle 事件（且是异步的）——不隔离的话
 * 「流式中自动展开」会被当成用户手动展开，之后永远收不起来。
 * 用 dataset.auto 标记一次，由 messages 上的 toggle 捕获监听器消掉。
 */
function setDetailsOpen(el, open) {
  if (el.open === open) return;
  el.dataset.auto = "1";
  el.open = open;
}

/**
 * live 工具块的身份键：有 `tool_use.id` 就按 id（并行工具各一张卡）；
 * 缺 id 时**不合成**（旧实现用 `${name}-${序号}`，并行时会造出重复卡），
 * 按 `blockIndex` 归位并标 `unpaired`，让它在块序里有个确定位置。
 */
function liveToolKey(ev, item) {
  if (ev.id) return `tool:${ev.id}`;
  return Number.isFinite(ev.blockIndex) ? `unpaired:${ev.blockIndex}` : `unpaired:${item.blocks.length}`;
}

/**
 * 工具事件（tool_call / tool_start / tool_progress / tool_end）一律 upsert **同一张卡**：
 * 身份 = `tool_use.id`（wire 上 tool_call.id / tool_start.id / tool_end.id 同源），
 * 卡片挂在声明它的 assistant message 的块位置（不是「当前 item」），并按 id 记进会话级
 * `state.cardByCallId` —— 历史里已有的卡片也能被后到的 `tool_end` 收口。
 */
function upsertToolBlock(ev) {
  let card = ev.id ? state.cardByCallId.get(ev.id) : null;
  // 块是这一帧新建的？只有「新工具卡」算新增块；后续 running/progress/end 都是同一张卡变长
  let created = false;
  if (!card) {
    const item = ensureAssistant(ev);
    const key = liveToolKey(ev, item);
    let block = item.blocks.find((b) => b.key === key);
    if (!block) {
      created = true;
      block = {
        kind: "toolCall",
        index: Number.isFinite(ev.blockIndex) ? ev.blockIndex : item.blocks.length,
        seq: item.blocks.length,
        key,
        // 没有 id 的调用无法与结果配对：标出来，不假装它是完整的一张卡
        unpaired: !ev.id,
        tool: {
          id: ev.id ?? null,
          name: ev.name ?? "tool",
          args: ev.args ?? null,
          state: "queued",
          preview: null,
          isError: false,
          durationMs: null,
          startedAt: null,
        },
      };
      item.blocks.push(block);
    }
    card = { item, block, tool: block.tool };
    if (ev.id) state.cardByCallId.set(ev.id, card);
  }
  const tool = card.tool;
  if (ev.name) tool.name = ev.name;
  if (ev.args !== undefined) tool.args = ev.args;
  if (ev.type === "tool_start") {
    tool.state = "running";
    tool.startedAt = Date.now();
  } else if (ev.type === "tool_progress") {
    tool.state = "running";
    tool.preview = ev.preview ?? tool.preview;
  } else if (ev.type === "tool_end") {
    tool.state = "done";
    tool.isError = ev.isError === true;
    tool.durationMs = ev.durationMs ?? null;
    tool.preview = ev.preview ?? tool.preview;
  }
  patchItem(card.item);
  // 新工具卡 = 新增块（贴底才跟到卡的开头）；同一张卡的 running/progress/end 只是变长，不重定位
  relocateFor(created ? "block" : "growth", { grewByBlock: created });
  return card;
}

/** 工具卡元素（块序里的一个位置；内容由 `patchBlock` 填）。 */
function createToolCard() {
  const card = document.createElement("details");
  card.className = "tool-card";
  const summary = document.createElement("summary");
  const name = document.createElement("span");
  name.className = "tool-name";
  const status = document.createElement("span");
  status.className = "tool-state";
  summary.append(name, status);
  const body = document.createElement("div");
  body.className = "tool-body";
  card.append(summary, body);
  return { el: card, refs: { card, name, status, body } };
}

/** 卡片正文分「参数 / 输出」两段；空段不画。 */
function toolSections(tool) {
  const sections = [];
  const input = toolInputText(tool);
  if (input) sections.push({ title: "参数", text: input, isError: false });
  if (tool.preview) sections.push({ title: tool.isError ? "错误输出" : "输出", text: tool.preview, isError: Boolean(tool.isError) });
  return sections;
}

function renderToolBody(body, tool) {
  const sections = toolSections(tool);
  // 只在内容真变了才重建：流式 tool_progress 每帧都来，重建会丢滚动位置
  const signature = `${tool.isError ? "E" : "O"}|${sections.map((s) => `${s.title}\u0000${s.text}`).join("\u0001")}`;
  if (body.dataset.sig === signature) return;
  body.dataset.sig = signature;
  body.textContent = "";
  if (!sections.length) {
    const empty = document.createElement("div");
    empty.className = "tool-empty";
    empty.textContent = tool.state === "done" ? "（这次调用没有文本输出）" : "等待输出…";
    body.append(empty);
    return;
  }
  for (const section of sections) {
    const wrap = document.createElement("div");
    wrap.className = "tool-section";
    const title = document.createElement("h4");
    title.textContent = section.title;
    const pre = document.createElement("pre");
    if (section.isError) pre.classList.add("is-error");
    pre.textContent = section.text;
    wrap.append(title, pre);
    body.append(wrap);
  }
}

function thinkingHint(item) {
  if (item.streaming) return "思考中…";
  const chars = [...(item.thinking ?? "")].length;
  return chars ? `${chars} 字` : "";
}

/** 思考块元素（块序里的一个位置）：折叠头 + 正文，内容由 `patchBlock` 填。 */
function createThinkingEl() {
  const thinking = document.createElement("details");
  thinking.className = "thinking-block";
  const summary = document.createElement("summary");
  const summaryLabel = document.createElement("span");
  summaryLabel.textContent = "思考过程";
  const hint = document.createElement("span");
  hint.className = "thinking-hint";
  summary.append(summaryLabel, hint);
  const body = document.createElement("div");
  body.className = "thinking-body";
  thinking.append(summary, body);
  return { el: thinking, refs: { thinking, thinkingBody: body, thinkingHint: hint } };
}

/** 按块类型造元素（每个块位置一个元素，存在 `block.refs` 上复用）。 */
function createBlockEl(block) {
  if (block.kind === "thinking") return createThinkingEl();
  if (block.kind === "text") {
    const bubble = document.createElement("div");
    bubble.className = "bubble md";
    return { el: bubble, refs: { bubble } };
  }
  return createToolCard();
}

/**
 * 用户气泡旁的两个常显图钉（用户反馈：提问侧原来没有图标可复制、也没法回到一处编辑，
 * 只能右键/长按才发现）：复制原文 + 回到此处编辑（回滚到这条提问，把原文回填输入框）。
 * 用图标按钮而不是文字条，是为了不占行高；大小按触控下限（44px 高用 padding 撑）。
 * @param {any} item 渲染项
 * @returns {HTMLElement}
 */
function createUserTools(item) {
  const row = document.createElement("div");
  row.className = "msg-tools";
  const defs = [
    { act: "copy", glyph: "⧉", label: "复制这条提问" },
    { act: "rewind", glyph: "✎", label: "回到此处编辑（回滚到这条提问并回填输入框）" },
  ];
  for (const def of defs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.act = def.act;
    btn.textContent = def.glyph;
    btn.title = def.label;
    btn.setAttribute("aria-label", def.label);
    btn.addEventListener("click", () => runMsgAction(def.act, item));
    row.append(btn);
  }
  return row;
}

function buildItemEl(item) {
  const wrap = document.createElement("div");
  wrap.className = `msg ${item.role}`;

  if (item.role === "user") {
    const bubble = document.createElement("div");
    bubble.className = "bubble md";
    const tools = createUserTools(item);
    wrap.append(bubble, tools);
    item.refs = { bubble, tools };
    item.el = wrap;
    return wrap;
  }

  const blocks = document.createElement("div");
  blocks.className = "msg-blocks";
  // 竖排 + 6px 间距（与 .msg 的 gap 同值）：块顺序完全由数据决定，不再有固定槽位
  blocks.style.display = "flex";
  blocks.style.flexDirection = "column";
  blocks.style.gap = "6px";
  blocks.style.minWidth = "0";
  const meta = document.createElement("div");
  meta.className = "meta";

  // 不再有常显操作行（`.msg-actions`）：复制/分叉/用量走气泡上的右键 / 长按上下文菜单
  wrap.append(blocks, meta);
  item.refs = { blocks, meta };
  // 整屏重画后旧块元素已脱离文档：清掉元素引用，让 patchItem 重新造（块数据留在 item.blocks 上）
  for (const block of item.blocks ?? []) {
    block.el = null;
    block.refs = null;
  }
  item.el = wrap;
  return wrap;
}

function appendItemEl(item) {
  const box = $("messages");
  const empty = box.querySelector(".empty");
  if (empty) empty.remove();
  const el = buildItemEl(item);
  box.append(el);
  patchItem(item);
  scheduleProgress();
  // 新消息只在贴底时跟随（F8）；用户上滑后在读上文，位置必须原地不动
  relocateFor("block", { grewByBlock: true });
}

/**
 * 流式增量节流（X3，与安卓 deltaFlushMs=80 同值）：text_delta/thinking_delta 可能每帧都到，
 * 80ms 内只重渲一次；text_end/assistant_message 等终止事件必须 flushPatch 立即落屏。
 */
function schedulePatch(item) {
  if (!item || item.flushTimer) return;
  item.flushTimer = setTimeout(() => {
    item.flushTimer = null;
    // 流式增量只是「同一个气泡变长」：**不**动 scrollTop（R4 抖动根因）；
    // 用户的焦点就停在原位，新内容在下方追加，不会被每帧顶上去。
    patchItem(item);
  }, DELTA_FLUSH_MS);
}

function flushPatch(item) {
  if (!item) return;
  if (item.flushTimer) {
    clearTimeout(item.flushTimer);
    item.flushTimer = null;
  }
  patchItem(item);
  // 只有终止事件（text_end / assistant_message / settled / turn_end）会走 flushPatch：
  // 在这里同步「每轮操作行」的挂载/摘除，流式增量（schedulePatch）不做整表扫描。
  syncTurnActions();
}

/**
 * 每轮回答末尾的直达按键（对齐安卓 TurnActions / PLAN mobile-r12 F1）：
 * 落盘后常显，不用右键或长按才发现。宿主 = 一轮最后一条定稿的 assistant（见 `turnTails`）；
 * 本轮没有正文（被 abort 的空回答 / 只跑了工具）时只留「回滚（撤回本轮）」与分叉。
 */
const TURN_ACTION_DEFS = [
  { act: "copy", label: "复制", title: "复制这条回答全文" },
  { act: "speak", label: "朗读", title: "朗读 / 停止（浏览器 TTS）" },
  { act: "fork", label: "分叉", title: "从这一轮之后分叉成新会话" },
  { act: "rewind", label: "回滚", title: "回滚到这一轮之前：分叉新分支并把用户原文回填输入框" },
  { act: "usage", label: "用量", title: "这一轮的用量" },
];

function syncTurnActions() {
  const tails = turnTails(state.items, { streaming: state.streaming });
  const byReply = new Map(tails.map((tail) => [tail.reply, tail]));
  for (const item of state.items) {
    const refs = item.refs;
    if (item.role !== "assistant" || !refs) continue;
    const tail = byReply.get(item);
    if (!tail) {
      if (refs.actions) {
        refs.actions.remove();
        refs.actions = null;
      }
      continue;
    }
    if (!refs.actions) {
      const row = document.createElement("div");
      row.className = "turn-actions";
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", "这一轮的操作");
      for (const def of TURN_ACTION_DEFS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.act = def.act;
        btn.textContent = def.label;
        btn.title = def.title;
        btn.addEventListener("click", () => runMsgAction(def.act, item));
        row.append(btn);
      }
      refs.actions = row;
      item.el.append(row);
    }
    // 正文为空（abort 空回答 / 只跑了工具）时复制与朗读没有意义，回滚改叫「撤回本轮」：
    // 用户报的就是这个——中断后的空轮没任何按键，撤不回去。
    const hasText = Boolean(String(item.text ?? "").trim());
    for (const act of ["copy", "speak"]) {
      const btn = refs.actions.querySelector(`[data-act="${act}"]`);
      if (btn) btn.hidden = !hasText;
    }
    const speak = refs.actions.querySelector('[data-act="speak"]');
    if (speak) speak.textContent = speakingItem === item ? "停止" : "朗读";
    const usage = refs.actions.querySelector('[data-act="usage"]');
    if (usage) usage.hidden = !item.usage;
    const rewind = refs.actions.querySelector('[data-act="rewind"]');
    if (rewind) {
      rewind.hidden = !tail.user;
      rewind.textContent = hasText ? "回滚" : "撤回本轮";
      rewind.title = hasText
        ? "回滚到这一轮之前：分叉新分支并把用户原文回填输入框"
        : "撤回这一轮（被中断/没有回答）：分叉到这条提问之前，并把提问原文回填输入框";
    }
  }
}

/** 渲染一个块（思考 / 正文 / 工具卡）。只填空，不决定位置 —— 位置由 `patchItem` 按块序摆。 */
function patchBlock(item, block) {
  if (block.kind === "thinking") {
    // 没有思考正文就整块不画（以前会留一个空的虚线框，看着像空行）
    const thinking = block.text ?? "";
    block.refs.thinking.hidden = !thinking;
    if (!thinking) return;
    block.refs.thinkingBody.textContent = thinking;
    block.refs.thinkingHint.textContent = thinkingHint(item);
    // 折叠口径的唯一判据在 model.js#foldOpenFor：
    // 「收起全部过程」下即使流式新块也不重开；用户手动开关过的不再自动覆盖；否则流式中展开、结束后收起
    const thinkOpen = foldOpenFor({
      foldedAll: processFoldedNow(),
      touched: block.refs.thinking.dataset.touched === "1",
      auto: Boolean(item.streaming),
    });
    if (thinkOpen !== null) setDetailsOpen(block.refs.thinking, thinkOpen);
    return;
  }
  if (block.kind === "text") {
    // 正文为空时不画气泡（否则「思考过程」与工具卡之间多出一个空框）
    const html = renderMarkdown(block.text ?? "");
    const visible = Boolean(block.text);
    block.refs.bubble.hidden = !visible;
    block.refs.bubble.innerHTML = visible ? html + (item.streaming ? '<span class="typing"></span>' : "") : "";
    return;
  }
  const tool = block.tool;
  block.refs.name.textContent = tool.name || "tool";
  block.refs.status.textContent = toolStateText(tool);
  block.refs.status.classList.toggle("err", Boolean(tool.isError));
  renderToolBody(block.refs.body, tool);
  // 与思考块同一套口径（foldOpenFor）：默认「跑着的卡展开、跑完收起」
  const cardOpen = foldOpenFor({
    foldedAll: processFoldedNow(),
    touched: block.refs.card.dataset.touched === "1",
    auto: tool.state === "running",
  });
  if (cardOpen !== null) setDetailsOpen(block.refs.card, cardOpen);
}

/**
 * 插件注入消息（pi-plugins `notifyTag`，语法冻结）的可折叠系统条：
 * 标签在 `summary` 里当徽标，`【pi:handoff:kickoff】` 后面的正文（kickoff 的 `# <goal>`）放折叠体。
 * 只在第一次命中标签时造一次，之后复用同一个 `<details>`（保留用户的展开状态）。
 */
function ensureSysTag(item) {
  if (item.refs.sysTag) return item.refs.sysTag;
  const bar = document.createElement("details");
  bar.className = "sys-tag";
  const summary = document.createElement("summary");
  const glyph = document.createElement("span");
  glyph.className = "sys-tag-glyph";
  glyph.textContent = "▸";
  const head = document.createElement("span");
  head.className = "sys-tag-head";
  head.textContent = "系统消息";
  const label = document.createElement("span");
  label.className = "sys-tag-tag";
  summary.append(glyph, head, label);
  const body = document.createElement("div");
  body.className = "sys-tag-body md";
  bar.append(summary, body);
  item.el.insertBefore(bar, item.el.firstChild);
  item.refs.sysTag = bar;
  item.refs.sysTagLabel = label;
  item.refs.sysTagBody = body;
  return bar;
}

/**
 * 用户侧渲染项的两种形态（r6-compat C-W 第 4 件）：
 * - 无标签（用户手敲的普通提问）⇒ 照旧一个 md 气泡 + 复制/回填图钉；
 * - 有 `【pi:<source>[:<kind>]】` 标签（插件注入的 handoff kickoff 等）⇒ 换成可折叠系统徽标条，
 *   **不按普通用户气泡排**（气泡与图钉都隐藏，正文放折叠体里）。
 */
function patchUserItem(item) {
  const refs = item.refs;
  const wrap = item.el;
  const tag = notifyTagOf(item.text);
  if (!tag) {
    wrap?.classList.remove("tagged");
    if (refs.sysTag) refs.sysTag.hidden = true;
    refs.bubble.hidden = false;
    refs.tools.hidden = false;
    refs.bubble.innerHTML = renderMarkdown(item.text);
    return;
  }
  const bar = ensureSysTag(item);
  bar.hidden = false;
  bar.title = item.text ?? "";
  wrap?.classList.add("tagged");
  refs.bubble.hidden = true;
  refs.bubble.innerHTML = "";
  refs.tools.hidden = true;
  refs.sysTagLabel.textContent = tag.tag;
  refs.sysTagBody.innerHTML = tag.body ? renderMarkdown(tag.body) : "";
}

function patchItem(item) {
  const refs = item.refs;
  if (!refs) return;
  // 内容变了：窗口块按「可见刻度范围」重画（刻度位置与像素无关，不用重量高度）
  progressInvalidate();
  if (item.role === "user") {
    patchUserItem(item);
    return;
  }
  // 块顺序 = 数据顺序（index 升序、同 index 按到达序 seq）。文本聚合也从块算，只有一处真源。
  const ordered = orderBlocks(item.blocks);
  item.text = ordered.filter((b) => b.kind === "text").map((b) => b.text).join("\n");
  item.thinking = ordered.filter((b) => b.kind === "thinking").map((b) => b.text).join("\n");
  // 依序摆位：只挪位置、不整段重画（重画会丢工具卡/思考块的折叠状态与滚动位置）
  let anchor = null;
  for (const block of ordered) {
    if (!block.el) {
      const made = createBlockEl(block);
      block.el = made.el;
      block.refs = made.refs;
    }
    const want = anchor ? anchor.nextSibling : refs.blocks.firstChild;
    if (want !== block.el) refs.blocks.insertBefore(block.el, want);
    patchBlock(item, block);
    anchor = block.el;
  }
  // 每轮一行（R4 用户口径）：`模型（仅变化时） · 耗时 · 缓存命中 · 本轮上下文 216.2k/1M · 速率 · 费用`。
  // stopReason 一律不上屏（`toolUse` 那种值只是个流式阶段的内部标记，用户看到的却是「本轮状态」）。
  // 字段顺序与四舍五入都由 model.js#turnUsageText 定，这里只决定「模型名要不要出现」。
  const usageText = turnUsageText(item.usage, {
    durationMs: item.durationMs,
    contextWindow: state.stats?.contextUsage?.contextWindow ?? null,
  });
  const metaLine = [turnModelLabel(item.model, previousTurnModel(item)), usageText].filter(Boolean).join(" · ");
  refs.meta.textContent = metaLine;
  // `turn-usage` 标记：这一行带本轮用量（CSS 用它上 `tabular-nums`，流式时数字不会左右抽动）
  refs.meta.classList.toggle("turn-usage", Boolean(metaLine));
}

/**
 * 上一条已渲染轮次的模型（模型名只在变时出现，见 model.js#turnModelLabel）：
 * 先找它前面最近一条带模型的渲染项，本轮是第一条时用会话默认模型做基准。
 */
function previousTurnModel(item) {
  const items = state.items ?? [];
  const idx = items.indexOf(item);
  for (let i = (idx === -1 ? items.length : idx) - 1; i >= 0; i -= 1) {
    if (items[i]?.model) return items[i].model;
  }
  const sessionModel = state.session?.model;
  return typeof sessionModel === "string" ? sessionModel : (sessionModel?.id ?? "");
}

function renderMessages({ keepScroll = false } = {}) {
  const box = $("messages");
  box.textContent = "";
  // 渲染即重建会话级索引：byKey 只装 live 项（身份 = 一条 message），
  // cardByCallId 覆盖历史 + 实时两个来源（历史卡片也能被后到的 tool_end 收口）。
  state.byKey.clear();
  state.cardByCallId.clear();
  progress.entryIndex = new Map();
  state.items.forEach((item, index) => {
    if (item.key) state.byKey.set(item.key, item);
    // 刻度/跳转按 entryId 认条目：拿不到就说明这条检查点还没加载（跳转会走 around 拉页）
    if (item.entryId) progress.entryIndex.set(item.entryId, index);
    for (const block of item.blocks ?? []) {
      if (block.kind === "toolCall" && block.tool?.id) state.cardByCallId.set(block.tool.id, { item, block, tool: block.tool });
    }
  });
  if (!state.items.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = state.sessionId ? "还没有消息，直接发第一条吧。" : "从左上角选一个会话，或新建一个。";
    box.append(empty);
    progressInvalidate();
    drawProgress();
    return;
  }
  // 先离屏拼好再一次性插入：逐条 append 会让每条消息各触发一次布局，
  // 60 条历史在低端机/公网上就是肉眼可见的卡顿。
  const frag = document.createDocumentFragment();
  for (const item of state.items) {
    const el = buildItemEl(item);
    frag.append(el);
    patchItem(item);
  }
  box.append(frag);
  syncTurnActions();
  // 渲染项整批换了（item 对象全新建）：刻度与窗口块失效，按新的 scrollHeight 重画
  progressInvalidate();
  drawProgress();
  // 整屏重画只在开会话/载入历史时发生（F8 的「主动进入」），默认强制贴底；
  // 「加载更早」是 prepend，必须由调用方先 captureScrollAnchor 再 restore，绝不贴底。
  if (!keepScroll) scrollToBottom();
}

function scrollToBottom() {
  const box = $("messages");
  box.scrollTop = box.scrollHeight;
  // 程序化滚底后 scroll 事件会异步回来复核一次，这里先把状态置上，避免在回包前被当成“已上滑”
  state.pinned = true;
  state.lastScrollTop = box.scrollTop;
  $("btn-jump").hidden = true;
}

/**
 * 「要不要改 scrollTop」的唯一闸门（判据 = model.js#shouldRelocate，可 node 单测）。
 * **贴底（pinned）不等于「跟随生成中的尾部增长」**（R4）：尾部同一个气泡/工具卡变长时不碰
 * `scrollTop`，只有 ①用户主动 ②新增块 ③轮次结束 三种情况重定位一次。
 * @param {"user"|"block"|"turnEnd"|"growth"} reason
 * @returns {boolean} 真的重定位了没有
 */
function relocateFor(reason, { grewByBlock = false } = {}) {
  if (!shouldRelocate({ pinned: state.pinned, reason, grewByBlock })) return false;
  scrollToBottom();
  return true;
}

// ---------- 会话右侧进度条（r5：全局刻度 + 按次数均分） ----------
//
// 口径 = PLAN `.pi/plans/r5-paging-focus/PLAN.md` §0.1，纯函数全在 `model.js`，这里只做测量 + 接线：
// - 刻度集合来自**服务端** `GET /v1/sessions/:id/marks`（`state.marks`），与已加载多少页无关；
// - 位置 `markRatio(k, n) = (k + 0.5) / n`：按次数均分，像素长度完全不参与；
// - 拖动/点按只决定序号（`markSeekIndex`），落点 = 该检查点条目上边缘贴视口顶；未加载则先 `around` 拉页；
// - 窗口块由「视口首/末可见刻度序号」算（`markWindow`），不用像素比例；
// - 只有右缘 18px 内起手才接管（容器本身就是那 18px 宽的透明命中区），其它区域照常滚动/选字；
// - 纯视觉辅助（容器 aria-hidden），内容可读性不押在它身上。

/** 松手后轨道保持粗的时长（ms，与安卓 `SCROLL_BAR_ACTIVE_HOLD_MS` 同值）。 */
const PROGRESS_RELEASE_HOLD_MS = 300;

const progress = {
  dragging: false,
  pointerId: -1,
  /** 手势用的轨道几何（视口 px，取自 track 的 rect；只在起手/尺寸变化时量）。 */
  railTop: 0,
  railHeight: 0,
  /** 容器顶（视口 px）：预览气泡按手指 y 定位用。 */
  barTop: 0,
  /** 渲染项/字号变化就 +1；刻度 DOM 用它判断要不要重建（滚动帧一律不重建）。 */
  rev: 0,
  ticksRev: -1,
  /** 刻度渲染缓存：[{ratio, preview, kind, index, entryId}]，ratio 0=轨道顶/最旧。 */
  ticks: [],
  /** `entryId → state.items 下标`（renderMessages 时重建）：刻度/窗口块按身份查，不按像素猜。 */
  entryIndex: new Map(),
  drawFrame: 0,
  seekFrame: 0,
  pendingY: 0,
  idleTimer: 0,
};

/**
 * 渲染项或刻度集合换了（新消息 / prepend / 整屏重画 / `/marks` 落地）：刻度 DOM 失效。
 * 滚动帧不重建，只有 `rev` 变了才重建一次（`refreshProgressTicks`）。
 */
function progressInvalidate() {
  progress.rev += 1;
}

/**
 * 把进度条贴到消息区右缘：容器 top/height = `#messages` 的实测矩形。
 * `#app` 是 `position: fixed`，天然是绝对定位的定位祖先，不用额外加 `position: relative`。
 */
function positionProgressRail() {
  const bar = $("scroll-progress");
  const box = $("messages");
  if (!bar || !box) return;
  const rect = box.getBoundingClientRect();
  const appTop = $("app").getBoundingClientRect().top;
  bar.style.top = `${Math.round(rect.top - appTop)}px`;
  bar.style.height = `${Math.round(rect.height)}px`;
  progress.barTop = rect.top;
  const track = $("scroll-progress-track");
  if (track) {
    const rail = track.getBoundingClientRect();
    progress.railTop = rail.top;
    progress.railHeight = rail.height;
  }
}

/** 视口里首/末可见刻度的序号（拿不到某刻度的已加载条目就跳过它）。 */
function visibleMarkRange() {
  const box = $("messages");
  const marks = state.marks ?? [];
  if (!box || !marks.length) return { first: -1, last: -1 };
  const boxRect = box.getBoundingClientRect();
  const top = boxRect.top;
  const bottom = boxRect.bottom;
  let firstItem = -1;
  let lastItem = -1;
  state.items.forEach((item, index) => {
    if (!item.el) return;
    const rect = item.el.getBoundingClientRect();
    if (rect.bottom <= top + 1 || rect.top >= bottom - 1) return;
    if (firstItem < 0) firstItem = index;
    lastItem = index;
  });
  if (firstItem < 0) return { first: -1, last: -1 };
  let first = -1;
  let last = -1;
  let atOrBefore = -1;
  marks.forEach((mark, k) => {
    const index = progress.entryIndex.get(mark?.entryId);
    if (index === undefined) return; // 该检查点还没加载：窗口块无从映射
    if (index <= firstItem) atOrBefore = k;
    if (index >= firstItem && index <= lastItem) {
      if (first < 0) first = k;
      last = k;
    }
  });
  // 视口里一个刻度都没有（超长单条）：退化到「视口顶之前的最后一条刻度」，块高给最小值
  if (first < 0) {
    const k = atOrBefore >= 0 ? atOrBefore : 0;
    return { first: k, last: k };
  }
  return { first, last };
}

/** 窗口块（当前可见刻度范围）。滚动帧只碰 transform/height，不重建 DOM。 */
function drawProgress() {
  const bar = $("scroll-progress");
  const box = $("messages");
  const track = $("scroll-progress-track");
  const block = $("scroll-progress-window");
  if (!bar || !box || !track || !block) return;
  const contentPx = box.scrollHeight;
  const viewportPx = box.clientHeight;
  const marksCount = state.marks?.length ?? 0;
  // 内容不够一屏就没有可滚的；刻度是服务端全局检查点，拿不到（未回/失败）就整条收起 ——
  // 绝不退回「用已加载 items 自算」：那正是用户报的错（只看得到懒加载范围内的检查点）。
  bar.hidden = contentPx - viewportPx <= 1 || marksCount <= 0;
  if (bar.hidden) return;
  const range = visibleMarkRange();
  const win = markWindow(state.marks, range.first, range.last);
  // translateY 用布局 px；轨道高度取 positionProgressRail 缓存的 railHeight（= 轨道 rect 高）。
  // **不要**在这里读 track.clientHeight：滚动帧里「先写 style.height 再读布局」会强制一次同步布局，
  // 长会话 60fps 下拉低帧率（复核 #1）。缓存失效由 ResizeObserver → positionProgressRail 负责。
  block.style.height = `${win.height * 100}%`;
  block.style.transform = `translateY(${(win.top * progress.railHeight).toFixed(2)}px)`;
}

/** 合帧：滚动事件可能每帧来好几个，画窗口块并到下一帧一次。 */
function scheduleProgress() {
  if (progress.drawFrame) return;
  progress.drawFrame = requestAnimationFrame(() => {
    progress.drawFrame = 0;
    drawProgress();
  });
}

/**
 * 刻度 = 服务端会话全局检查点（`state.marks`），位置按序号均分（`markRatio`）。
 * 与已加载多少页无关，也不测任何高度：只在刻度集合/渲染项变化后重建一次（`progress.ticksRev`）。
 * 服务端 `truncated` 时给轨道一个「旧刻度缺失」的标注（不伪造缺失的刻度）。
 */
function buildProgressTicks() {
  const bar = $("scroll-progress");
  const host = $("scroll-progress-ticks");
  if (!host) return;
  const total = state.marks?.length ?? 0;
  host.textContent = "";
  const frag = document.createDocumentFragment();
  const ticks = [];
  // 刻度集合 = model.js#progressTickMarks（服务端 marks 的纯搬运，两类不同样式）
  for (const mark of progressTickMarks(state.marks)) {
    const ratio = markRatio(mark.index, total);
    // 只能落到两种 class 上：`.scroll-progress-tick` 本体是不上色的底样式，kind 写错就看不见刻度
    const kind = mark.kind === "ai" ? "ai" : "user";
    const tick = document.createElement("div");
    tick.className = `scroll-progress-tick ${kind}`;
    tick.style.top = `${(ratio * 100).toFixed(3)}%`;
    frag.append(tick);
    ticks.push({ ratio, preview: mark.preview, kind, index: mark.index, entryId: mark.entryId });
  }
  host.append(frag);
  progress.ticks = ticks;
  progress.ticksRev = progress.rev;
  if (bar) {
    bar.classList.toggle("truncated", state.marksTruncated);
    if (state.marksTruncated) bar.title = `会话过长：只标了最近 ${total} 条检查点（旧刻度缺失）`;
    else bar.removeAttribute("title");
  }
}

/** 需要时重建刻度（渲染项没变就直接复用上一次的 DOM）。 */
function refreshProgressTicks() {
  if (progress.ticksRev === progress.rev) return;
  positionProgressRail();
  buildProgressTicks();
}

/**
 * 拉服务端会话**全局**检查点（刻度的唯一真源；`GET /v1/sessions/:id/marks`）。
 * 切会话/收到新 assistant 定稿时重拉；请求在飞时只记一个 pending，落地后再补拉一次。
 * 失败（老服务端没这条路由 / 网络）⇒ 清空刻度并整条隐藏。**不许**退回用 `state.items` 自算：
 * 那只能看到懒加载范围内的一部分检查点，正是用户报的错。
 */
async function loadMarks(id) {
  if (!id) return;
  if (state.marksLoading) {
    state.marksPending = true;
    return;
  }
  state.marksLoading = true;
  try {
    const data = await api(`/v1/sessions/${encodeURIComponent(id)}/marks`);
    if (state.sessionId !== id) return; // 切会话了：晚到的回包丢掉
    state.marks = Array.isArray(data?.marks) ? data.marks : [];
    state.marksTruncated = data?.truncated === true;
  } catch {
    if (state.sessionId !== id) return;
    state.marks = [];
    state.marksTruncated = false;
  } finally {
    state.marksLoading = false;
    if (state.sessionId === id) {
      progressInvalidate();
      if ($("scroll-progress")?.classList.contains("active")) refreshProgressTicks();
      drawProgress();
    }
    if (state.marksPending) {
      state.marksPending = false;
      loadMarks(state.sessionId).catch(() => {});
    }
  }
}

/** 常驻 3px / 激活 6px + 刻度显隐都挂在容器的 `.active` 上。 */
function setProgressActive(on) {
  const bar = $("scroll-progress");
  if (!bar) return;
  clearTimeout(progress.idleTimer);
  progress.idleTimer = 0;
  bar.classList.toggle("active", on);
  if (on) refreshProgressTicks();
  else $("scroll-progress-preview").hidden = true;
}

/** 松手/移出后回常态（拖动中不回落）。 */
function scheduleProgressIdle(delayMs = PROGRESS_RELEASE_HOLD_MS) {
  clearTimeout(progress.idleTimer);
  progress.idleTimer = setTimeout(() => {
    progress.idleTimer = 0;
    if (progress.dragging) return;
    setProgressActive(false);
  }, delayMs);
}

/** 落在手指附近的轮首只用来填预览气泡（≤40 字），**不参与落点**。 */
function updateProgressPreview(clientY) {
  const preview = $("scroll-progress-preview");
  if (!preview) return;
  if (!progress.ticks.length || progress.railHeight <= 0) {
    preview.hidden = true;
    return;
  }
  const p = Math.min(1, Math.max(0, (clientY - progress.railTop) / progress.railHeight));
  let best = null;
  for (const tick of progress.ticks) {
    if (!best || Math.abs(tick.ratio - p) < Math.abs(best.ratio - p)) best = tick;
  }
  preview.textContent = best?.preview ?? "";
  preview.style.top = `${Math.round(clientY - progress.barTop)}px`;
  preview.hidden = !preview.textContent;
}

/** 跳转请求合流：拖动时每帧都会来一个序号，正在拉页就先记住最后一个（避免请求风暴）。 */
const markJump = { busy: false, pending: -1 };

/**
 * 手指/鼠标 y → 刻度序号 → 跳到该检查点。**p 只决定序号**（`markSeekIndex`），
 * 不吸附到像素位置、不做线性滚动（PLAN r5 §0.1）。手势 = 显式跳转 ⇒ 关跟随闸。
 */
function progressSeek(clientY) {
  const marks = state.marks ?? [];
  if (!marks.length || !(progress.railHeight > 0)) return;
  const p = (clientY - progress.railTop) / progress.railHeight;
  const k = markSeekIndex(p, marks.length);
  state.pinned = false;
  drawProgress();
  updateProgressPreview(clientY);
  seekMark(k);
}

/** 发起一次跳转；上一次的 `around` 还在飞就先记下序号，落地后再跳。 */
function seekMark(index) {
  const marks = state.marks ?? [];
  if (index < 0 || index >= marks.length) return;
  if (markJump.busy) {
    markJump.pending = index;
    return;
  }
  jumpToMark(index);
}

/**
 * 跳到第 k 条检查点（PLAN r5 §0.1 / P2）：
 * ① `entryId` 已在已加载条目里 ⇒ 上边缘贴视口顶；
 * ② 没加载过 ⇒ 先 `history?around=<entryId>` 取回该条邻域，重建列表（保留 live 尾部）后再滚过去 ——
 *    「拖到没加载的检查点」必须能触发懒加载，不许点了没反应。
 * **必须**关掉 `state.pinned`：否则紧跟的 block/turnEnd 事件会把视图拽回底部。
 */
async function jumpToMark(index) {
  const mark = (state.marks ?? [])[index];
  if (!mark) return;
  state.pinned = false;
  $("btn-jump").hidden = isPinned($("messages"));
  const loaded = state.items[progress.entryIndex.get(mark.entryId)] ?? null;
  if (loaded) {
    scrollItemTop(loaded);
    return;
  }
  markJump.busy = true;
  try {
    const ok = await loadMarkNeighborhood(mark.entryId);
    if (!ok) return;
    const landed = state.items[progress.entryIndex.get(mark.entryId)] ?? null;
    if (landed) scrollItemTop(landed);
  } finally {
    markJump.busy = false;
    const next = markJump.pending;
    markJump.pending = -1;
    if (next >= 0 && next !== index) jumpToMark(next);
  }
}

/**
 * 取回某检查点附近的一页历史（`history?around=<entryId>`），用回包重建列表并保留 live 尾部。
 * `404 unknown_entry` ⇒ 提示「该检查点已不存在」并重拉 marks（会话被压缩/分叉后会发生）。
 * 这一页是**目标邻域**（可能不在会话尾部），所以不写本地历史缓存。
 */
async function loadMarkNeighborhood(entryId) {
  const id = state.sessionId;
  if (!id) return false;
  try {
    const hist = await api(historyAroundQuery(id, entryId, HISTORY_PAGE_SIZE));
    if (state.sessionId !== id) return false; // 期间切了会话
    const page = hist?.messages ?? [];
    state.historyRaw = page;
    state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : page.length;
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(page);
    state.historyHasMore = hist?.hasOlder ?? page.length < state.historyTotal;
    renderHistoryPreservingLive({ keepScroll: true });
    renderHistoryMore();
    return true;
  } catch (err) {
    if (err.code === "unknown_entry") {
      toast("该检查点已不存在");
      loadMarks(id).catch(() => {});
      return false;
    }
    showError(`跳转失败：${err.message}`);
    return false;
  }
}

/**
 * 跳转落点唯一语义：目标条目**上边缘贴视口顶部**，跳完不做二次纠偏（避免来回抖）。
 * `rect` 是缩放后的视口 px（`.messages` 有 zoom 档位），`scrollTop` 是本地下 px ⇒ 除以 scale。
 */
function scrollItemTop(item) {
  const box = $("messages");
  if (!box || !item?.el) return;
  const boxRect = box.getBoundingClientRect();
  const scale = box.clientHeight > 0 && boxRect.height > 0 ? boxRect.height / box.clientHeight : 1;
  const delta = (item.el.getBoundingClientRect().top - boxRect.top) / scale;
  if (Math.abs(delta) > 0.5) box.scrollTop += delta;
  state.lastScrollTop = box.scrollTop;
}

/** 渲染项变了 / 尺寸变了：刻度失效，位置重贴一次。 */
function progressRemeasure() {
  progressInvalidate();
  positionProgressRail();
  scheduleProgress();
}

/**
 * 进度条手势接线：只在右缘 18px 内起手才接管（容器本身就是那条透明命中区），
 * 单击与拖动走同一套线性映射（手指在哪，内容就到哪），拖动合帧到 requestAnimationFrame。
 */
function bindScrollProgress() {
  const bar = $("scroll-progress");
  const track = $("scroll-progress-track");
  if (!bar || !track) return;
  const mine = (event) => progress.dragging && event.pointerId === progress.pointerId;
  bar.addEventListener("pointerdown", (event) => {
    if (event.button) return; // 只认主键 / 单指
    if (!progressHitTest(event.clientX, bar.getBoundingClientRect().right)) return; // 命中区外不接管
    positionProgressRail();
    if (!(progress.railHeight > 0)) return;
    event.preventDefault();
    progress.pointerId = event.pointerId;
    progress.dragging = true;
    progress.pendingY = event.clientY;
    // 捕获指针：手指/鼠标滑出 18px 后仍由这条轨道接管（拿不到捕获也不影响拖动本身）
    try {
      bar.setPointerCapture?.(event.pointerId);
    } catch {
      /* 合成事件/已被释放的 pointerId：忽略 */
    }
    setProgressActive(true);
    progressSeek(event.clientY);
  });
  bar.addEventListener("pointermove", (event) => {
    if (!mine(event)) return;
    event.preventDefault();
    progress.pendingY = event.clientY;
    if (progress.seekFrame) return;
    progress.seekFrame = requestAnimationFrame(() => {
      progress.seekFrame = 0;
      if (progress.dragging) progressSeek(progress.pendingY);
    });
  });
  const endDrag = (event) => {
    if (!mine(event)) return;
    progress.dragging = false;
    progress.pointerId = -1;
    try {
      if (bar.hasPointerCapture?.(event.pointerId)) bar.releasePointerCapture(event.pointerId);
    } catch {
      /* 同上 */
    }
    scheduleProgressIdle(PROGRESS_RELEASE_HOLD_MS);
  };
  bar.addEventListener("pointerup", endDrag);
  bar.addEventListener("pointercancel", endDrag);
  // 鼠标悬停也显刻度（触屏没有 hover，靠按下）
  bar.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "touch") return;
    positionProgressRail();
    setProgressActive(true);
  });
  bar.addEventListener("pointerleave", () => {
    if (!progress.dragging) scheduleProgressIdle(120);
  });
  // 消息区尺寸变了（窗口缩放 / 输入框长高 / 字号档位）：轨道重贴 + 窗口块重画
  if ("ResizeObserver" in window) {
    new ResizeObserver(() => {
      // 尺寸变了：可见刻度范围要重算（刻度位置本身与像素无关，不必重量）
      progressInvalidate();
      positionProgressRail();
      scheduleProgress();
    }).observe($("messages"));
  }
  positionProgressRail();
  scheduleProgress();
}

// ---------- 用量（每轮行 + 直达条 ◔ 用量弹层，W4） ----------

/**
 * 会话级 `stats` 落地：缓存到 `state.stats` 并重画每轮用量行（上下文占比需要窗口）。
 * 不再有常驻用量条：统计只在「每轮末尾」与「直达条 ◔ 用量」两处出现。
 */
function applyStats(stats) {
  state.stats = stats;
  for (const item of state.items) if (item.role === "assistant" && item.usage) patchItem(item);
  if ($("usage-stats") && !$("usage-stats").hidden) renderUsageStats();
}

/** 弹层内容：`state.stats` 的每个字段一行（缺失的不显示，不编数字）。 */
function renderUsageStats() {
  const box = $("usage-stats-grid");
  box.textContent = "";
  const rows = statsUsageRows(state.stats);
  if (!rows.length) {
    const empty = document.createElement("p");
    empty.className = "hint small";
    empty.textContent = state.sessionId ? "还没有用量数据（先发一条消息，或等本轮结束）" : "先打开一个会话";
    box.append(empty);
    return;
  }
  for (const [label, value] of rows) {
    const row = document.createElement("div");
    row.className = "usage-stat";
    const key = document.createElement("span");
    key.className = "usage-stat-label";
    key.textContent = label;
    const val = document.createElement("span");
    val.className = "usage-stat-value";
    val.textContent = value;
    row.append(key, val);
    box.append(row);
  }
}

function openUsageStats() {
  renderUsageStats();
  $("usage-stats").hidden = false;
}

function closeUsageStats() {
  $("usage-stats").hidden = true;
}

// ---------- 气泡上下文菜单 ----------
// 鼠标右键 / 触摸长按 ≥LONG_PRESS_MS 在**指针坐标**画一个 position:fixed 的小菜单（不是顶层页面、不是底栏 sheet）；
// pointerdown 到菜单外 / 窗口 blur / Escape / 消息区滚动 即销毁（W1-a）。
const LONG_PRESS_MOVE_PX = 10;
/** @type {{el: HTMLElement, hideTimer: number}|null} */
const ctxMenu = { el: null, forItem: null };
/** 当前朗读中的消息项（SpeechSynthesis 全屏只允许一条；再点同一项就是停止）。 */
let speakingItem = null;

function ensureCtxMenu() {
  if (ctxMenu.el) return ctxMenu.el;
  const menu = document.createElement("div");
  menu.id = "ctx-menu";
  menu.className = "ctx-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-act]");
    if (!btn || !ctxMenu.forItem) return;
    runMsgAction(btn.dataset.act, ctxMenu.forItem);
    closeCtxMenu();
  });
  document.body.append(menu);
  ctxMenu.el = menu;
  return menu;
}

function msgMenuItems(item) {
  // 文案对齐安卓（`messageMenuActions`）：复制全文 / 朗读 / 分叉会话 / 回滚 / 用量统计
  const items = [{ act: "copy", label: "复制全文" }];
  if (item.role === "assistant") {
    const speaking = speakingItem === item;
    items.push({ act: "speak", label: speaking ? "停止朗读" : "朗读" });
    items.push({ act: "fork", label: "分叉会话" });
    items.push({ act: "rewind", label: "回滚这一轮（编辑上一条提问）" });
  } else if (item.role === "user") {
    items.push({ act: "rewind", label: "回滚并编辑这条" });
  }
  if (item.usage) items.push({ act: "usage", label: "用量统计" });
  return items;
}

/** 这条消息所在那一轮的 user 消息（assistant 往前找最近一条 user；user 自带）。 */
function turnUserFor(item) {
  if (!item) return null;
  if (item.role === "user") return item;
  const start = state.items.indexOf(item);
  for (let i = start; i >= 0; i -= 1) {
    if (state.items[i].role === "user") return state.items[i];
  }
  return null;
}

/**
 * 回滚（对齐安卓「分叉 / 编辑并发送」）：从该轮 user 消息处分叉出新分支（**不动原会话**），
 * 服务端返回那条提问的原文，`forkSession` 已经把它回填到输入框，改完直接重发。
 */
async function rewindTo(item) {
  if (!state.sessionId) return;
  if (state.streaming) {
    toast("正在生成，先停止或等这一轮结束再回滚");
    return;
  }
  const userItem = turnUserFor(item);
  if (!userItem) {
    toast("这条回答之前没有用户消息，无法回滚");
    return;
  }
  await forkSession({ item: userItem });
}

/** 顶栏「回滚」：回滚最后一轮提问（最新一条 user 消息）。 */
function rewindLastTurn() {
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    if (state.items[i].role === "user") {
      rewindTo(state.items[i]);
      return;
    }
  }
  toast("还没有可回滚的提问");
}

/** 朗读/停止一条 assistant 消息（TTS；与安卓同一交互：进行中再点即停）。 */
function toggleSpeak(item) {
  const synth = window.speechSynthesis;
  if (!synth || typeof window.SpeechSynthesisUtterance !== "function") {
    toast("当前浏览器不支持朗读");
    return;
  }
  if (speakingItem === item) {
    synth.cancel();
    speakingItem = null;
    return;
  }
  const text = speechText(item.text);
  if (!text) {
    toast("这条回答没有可朗读的正文");
    return;
  }
  synth.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "zh-CN";
  utterance.onend = () => {
    if (speakingItem === item) speakingItem = null;
  };
  utterance.onerror = () => {
    if (speakingItem === item) speakingItem = null;
  };
  speakingItem = item;
  synth.speak(utterance);
}

/** 在视口内 clamp：菜单贴右边/底部时向左上翻转，永不溢出窗口。 */
function positionCtxMenu(menu, x, y) {
  menu.style.left = "0px";
  menu.style.top = "0px";
  const { width, height } = menu.getBoundingClientRect();
  const left = Math.max(4, Math.min(x, window.innerWidth - width - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - height - 4));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function openCtxMenu(item, x, y) {
  const menu = ensureCtxMenu();
  menu.textContent = "";
  for (const { act, label } of msgMenuItems(item)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.act = act;
    btn.setAttribute("role", "menuitem");
    btn.textContent = label;
    menu.append(btn);
  }
  ctxMenu.forItem = item;
  menu.hidden = false;
  positionCtxMenu(menu, x, y);
}

function closeCtxMenu() {
  if (!ctxMenu.el || ctxMenu.el.hidden) return;
  ctxMenu.el.hidden = true;
  ctxMenu.forItem = null;
}

async function runMsgAction(act, item) {
  if (act === "copy") {
    try {
      await navigator.clipboard.writeText(item.text ?? "");
      toast("已复制全文");
    } catch {
      toast("复制失败（浏览器不允许）");
    }
    return;
  }
  if (act === "speak") {
    toggleSpeak(item);
    return;
  }
  if (act === "fork") {
    await forkSession({ item });
    return;
  }
  if (act === "rewind") {
    await rewindTo(item);
    return;
  }
  if (act === "usage") {
    const u = item.usage;
    if (!u) {
      toast("这条回答没有用量数据");
      return;
    }
    // 字段名以 `turn_end.usage` 的真实 JSON 为准（input/output/cacheRead/cacheWrite/cost.total），
    // 以前用的是不存在的 `inputTokens/outputTokens` → 永远「入 0 · 出 0」（WEB-AUDIT P0-1）。
    const text = turnUsageText(u, {
      durationMs: item.durationMs,
      contextWindow: state.stats?.contextUsage?.contextWindow ?? null,
    });
    toast(text ? `本轮用量：${text}` : "这条回答没有用量数据");
  }
}

/** 消息元素 → 渲染项（菜单要拿 item 才能复制/分叉）。 */
function itemForEl(el) {
  const root = el?.closest?.(".msg");
  return root ? state.items.find((it) => it.el === root) ?? null : null;
}

function bindMsgContextMenu() {
  const box = $("messages");
  let press = null; // {timer, point}

  box.addEventListener("contextmenu", (event) => {
    const item = itemForEl(event.target);
    if (!item) return;
    event.preventDefault();
    openCtxMenu(item, event.clientX, event.clientY);
  });

  const cancel = () => {
    clearTimeout(press?.timer);
    press = null;
  };
  box.addEventListener("pointerdown", (event) => {
    // 鼠标左键/触摸/笔都认；鼠标右键交给 contextmenu（否则会先起长按计时）
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const item = itemForEl(event.target);
    if (!item) return;
    cancel();
    const point = { x: event.clientX, y: event.clientY };
    const timer = setTimeout(() => {
      press = null;
      openCtxMenu(item, point.x, point.y);
    }, LONG_PRESS_MS);
    press = { timer, point };
  });

  box.addEventListener("pointermove", (event) => {
    if (!press) return;
    if (Math.hypot(event.clientX - press.point.x, event.clientY - press.point.y) > LONG_PRESS_MOVE_PX) cancel();
  });
  box.addEventListener("pointerup", cancel);
  box.addEventListener("pointercancel", cancel);
  // 菜单开着时在消息区滚动（滚轮/触摸滑动都会触发 scroll）就销毁
  box.addEventListener("scroll", closeCtxMenu);
  // 点菜单以外任何地方销毁（capture 阶段，免得被 stopPropagation 绕开）
  document.addEventListener("pointerdown", (event) => {
    if (ctxMenu.el && !ctxMenu.el.hidden && !ctxMenu.el.contains(event.target)) closeCtxMenu();
  }, true);
  window.addEventListener("blur", closeCtxMenu);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeCtxMenu();
  });
}

/**
 * 锚定弹出菜单（#menu，R8-F1）：rail ⋯ / 顶栏 ⋯ / 任何「贴着按钮」的菜单都走 openMenuAt(anchor)。
 * 以前 #menu 是 `.menu { position:absolute; top:48px; right:8px }`，挂在折叠态被 `hidden` 的
 * #btn-menu 上 ⇒ 点图标栏 ⋯ 菜单出现在窗口右上角（用户截图）。现在落点现算：fixed + 视口
 * clamp + 下方放不下就上翻 + 左窄栏从按钮右侧长出（menuPlacement 纯函数）。
 */
const anchoredMenu = { el: null, anchor: null };

/** @param {HTMLElement} menu @param {HTMLElement} anchor */
function openMenuAt(menu, anchor) {
  // 另一张锚定菜单（顶栏 ⋯ / 组头 ⋮）还开着就先收掉，免得两张菜单叠在一起
  if (anchoredMenu.el && anchoredMenu.el !== menu) anchoredMenu.el.hidden = true;
  menu.hidden = false;
  menu.style.position = "fixed";
  // 先挪到窗口外量尺寸：量完再定位，否则首帧会从旧位置闪一次
  menu.style.left = "-9999px";
  menu.style.top = "0px";
  const size = menu.getBoundingClientRect();
  const pos = menuPlacement(anchor.getBoundingClientRect(), size, {
    width: window.innerWidth,
    height: window.innerHeight,
  });
  menu.style.left = `${Math.round(pos.left)}px`;
  menu.style.top = `${Math.round(pos.top)}px`;
  menu.dataset.placement = pos.placement;
  menu.dataset.anchor = anchor.id;
  anchoredMenu.el = menu;
  anchoredMenu.anchor = anchor;
}

/** @returns {boolean} 这次调用是否真关掉了菜单（Escape 用它决定要不要继续往下处理） */
function closeAnchoredMenu() {
  const menu = anchoredMenu.el;
  if (!menu || menu.hidden) return false;
  menu.hidden = true;
  delete menu.dataset.anchor;
  anchoredMenu.el = null;
  anchoredMenu.anchor = null;
  return true;
}

/** 点同一个按钮＝开关；点另一个锚点＝就地改挂到新按钮旁。 */
function toggleMenuAt(anchor) {
  const menu = $("menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) closeAnchoredMenu();
  else {
    // 菜单每次打开都按当前会话重算「收起/展开全部过程」的文案：状态可能被另一个会话改过
    syncProcessFoldLabel();
    openMenuAt(menu, anchor);
  }
}

/** 组头 ⋮ 菜单当前指向的 cwd（抽屉重画后锚点会换新，选择存这里不掉）。 */
let groupMenuCwd = null;

/**
 * 工作区组头 ⋮：复用同一个 openMenuAt(anchor) 定位器（不另写一套）。
 * 项集合 = 折叠/展开该组（低频）+ 删除工作区（红字，二次确认）。
 * 「查看全部会话」已删：与组尾「显示全部 N 个会话」是同一动作的重复入口。
 */
function toggleGroupMenu(anchor) {
  const menu = $("group-menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) {
    closeAnchoredMenu();
    return;
  }
  groupMenuCwd = anchor.dataset.cwd ?? null;
  const collapsed = state.collapsedGroups.includes(groupMenuCwd);
  $("btn-group-toggle").textContent = collapsed ? "展开该组" : "折叠该组";
  // 「未分类」（cwd 空串）不是一个真实工作区：没有可删的 cwd，删除项直接不出
  $("btn-group-delete").hidden = !groupMenuCwd;
  openMenuAt(menu, anchor);
}

/** 会话行 ⋮ 当前指向的会话 id（抽屉重画后锚点会换新，选择存这里不掉）。 */
let sessionMenuId = null;

/**
 * 会话行 ⋮（W3）：复用同一个 openMenuAt(anchor) 定位器（不另写一套）。
 * 菜单项顺序固定：重命名 / 复制为新分支 / 导出（HTML）/ 分享 / 删除 / 压缩上下文（PLAN §3）。
 * 注意 `rename/export/fork/compact` 走服务端 `requireLive()`：对**非当前会话**操作会 spawn
 * 一个 pi 子进程（秒级 + 占会话锁）；`delete` 不 spawn（只删文件，live 时才 stop）。
 */
function toggleSessionMenu(anchor, id) {
  const menu = $("session-menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) {
    closeAnchoredMenu();
    return;
  }
  sessionMenuId = id ?? null;
  openMenuAt(menu, anchor);
}

/** 会话行菜单的目标 id（缺省 = 当前会话，顶栏 ⋯ 行为不变）。 */
function sessionMenuTarget() {
  return sessionMenuId ?? state.sessionId;
}

/** 拉全量会话（删除工作区前统计用）：单页上限 1000，按 updatedAt 游标翻到底（最多 20 页防死循环）。 */
async function fetchAllSessions() {
  const rows = [];
  let before = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await api(olderSessionsQuery(before, 1000));
    const pageRows = Array.isArray(data?.sessions) ? data.sessions : [];
    rows.push(...pageRows);
    if (!data?.truncated || !pageRows.length) break;
    const cursor = pageRows[pageRows.length - 1]?.updatedAt;
    if (!cursor || cursor === before) break;
    before = cursor;
  }
  return mergeSessionPages(rows, []);
}

/**
 * 删除工作区（对齐安卓 mobile-r14 #4）：把该 cwd 下的会话逐个删掉（`?delete=1` 连会话文件），
 * 再清掉本地的折叠/展开/上次 cwd 入口；**磁盘上的目录/文件不动**。
 * 数量先补拉全量再统计 —— 抽屉只载入首页，按已载入行数算会少删（257 个会话的工作区就是这种）。
 */
async function deleteWorkspace() {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  if (!cwd) return;
  let rows;
  try {
    toast("正在统计该工作区的会话…");
    rows = await fetchAllSessions();
  } catch (err) {
    showError(`统计会话失败：${err.message}`);
    return;
  }
  const ids = rows.filter((row) => normalizeWorkspacePath(row.cwd) === cwd).map((row) => row.id);
  const ok = window.confirm(
    `删除工作区「${cwd}」下的 ${ids.length} 个会话？\n\n会话文件会一并删除且不可恢复；不会删除磁盘上的目录/文件。`,
  );
  if (!ok) return;
  if (ids.length) toast(`正在删除 ${ids.length} 个会话…`);
  const deletedIds = new Set();
  let failed = 0;
  for (const id of ids) {
    try {
      await api(`/v1/sessions/${encodeURIComponent(id)}?delete=1`, { method: "DELETE", body: {} });
      deletedIds.add(id);
    } catch {
      // 单条失败（409 被别的进程持锁 / 404）不中断整批，最后一次性报数
      failed += 1;
    }
  }
  // 只有全部删成功才移入口：有失败时工作区里还留着会话，收掉入口等于把它们藏起来
  if (!failed) {
    state.collapsedGroups = state.collapsedGroups.filter((path) => path !== cwd);
    store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups));
    state.expandedGroups.delete(cwd);
    if (normalizeWorkspacePath(store(STORE_KEYS.cwd) || "") === cwd) unstore(STORE_KEYS.cwd);
  }
  // 用「真删成功」的集合判断当前会话：409 持锁时它还在，不能把用户踢出去
  const currentDeleted = Boolean(state.sessionId) && deletedIds.has(state.sessionId);
  if (currentDeleted) await resetSessionView();
  else {
    await loadSessions().catch(() => {});
    renderDrawer();
  }
  const done = deletedIds.size;
  toast(
    failed
      ? `已删除 ${done} 个会话，${failed} 个失败（可能被其它进程持锁；工作区未移除）`
      : `已删除 ${done} 个会话（磁盘目录/文件未动）`,
  );
}

function toggleGroupCollapsed() {
  const cwd = groupMenuCwd;
  closeAnchoredMenu();
  if (!cwd) return;
  state.collapsedGroups = toggleCollapsedGroup(state.collapsedGroups, cwd);
  store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups));
  renderDrawer();
}

/** 销毁路径：外部点击 / 失焦 / 任何滚动（fixed 菜单不跟滚）/ resize（窗口变了就得重算）。 */
function bindAnchoredMenu() {
  for (const menu of [$("menu"), $("group-menu"), $("session-menu"), $("live-menu"), $("agent-panel")]) {
    menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  }
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!anchoredMenu.anchor) return;
      // 锚点自己的点击交给 toggle* 入口，否则会「先关再开」
      if (anchoredMenu.el.contains(event.target) || anchoredMenu.anchor.contains(event.target)) return;
      closeAnchoredMenu();
    },
    true,
  );
  window.addEventListener("blur", () => closeAnchoredMenu());
  // 捕获阶段收所有滚动容器（消息区 / 会话列表 / 窗口）的事件
  window.addEventListener("scroll", () => closeAnchoredMenu(), true);
  window.addEventListener("resize", () => closeAnchoredMenu());
}

async function refreshStats() {
  if (!state.sessionId) return;
  try {
    const data = await api(`/v1/sessions/${state.sessionId}/stats`);
    applyStats(data?.stats ?? null);
  } catch {
    // 统计失败不影响聊天
  }
}

// ---------- 流式 ----------

function setConn(cls, title) {
  const dot = $("conn-dot");
  dot.className = `dot ${cls}`;
  dot.title = title;
}

function stopFrameWatchdog() {
  clearInterval(state.frameWatchdog);
  state.frameWatchdog = null;
}

function stopLease() {
  clearInterval(state.leaseTimer);
  state.leaseTimer = null;
  state.leaseSessionId = null;
}

/** 断线期间每 30s 打一次 /lease；回 live:false 说明服务端已回收，停止打点。 */
function startLease(id) {
  if (state.leaseTimer && state.leaseSessionId === id) return;
  stopLease();
  state.leaseSessionId = id;
  state.leaseTimer = setInterval(() => {
    // 已重连或已切会话就不再续租
    if (state.sessionId !== id || state.stream) return;
    api(`/v1/sessions/${id}/lease`, { method: "POST", body: {} })
      .then((res) => {
        if (res && res.live === false) stopLease();
      })
      .catch(() => {});
  }, LEASE_INTERVAL_MS);
}

/** SSE 断开后的统一收尾：关探活、起续租、按 2s 退避重连（同会话才重连）。 */
function onStreamDown(id) {
  stopFrameWatchdog();
  startLease(id);
  if (state.sessionId !== id || state.stream) return;
  setConn("off", "连接断开，正在重连…");
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(() => {
    if (state.sessionId === id && !state.stream) connectStream();
  }, 2000);
}

function connectStream() {
  if (state.stream) {
    state.stream.close();
    state.stream = null;
  }
  stopFrameWatchdog();
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  if (!state.sessionId) return;
  setConn("busy", "连接中");
  // 不用 EventSource 的内置重连：它把 URL 里的 `since` 原样重发，而服务端
  // `since ?? last-event-id` 里 `since=0` 会赢 ⇒ 每次断线都从头回放（历史重复渲染）。
  // 所以游标自己管：首连 since=0 丢掉 `live` 之前的回放（历史已由 /history 渲染），
  // 断开后按 since=lastSeq 重连，回放里出现的就只是断线期间的新事件。
  const id = state.sessionId;
  const es = new EventSource(`/v1/sessions/${id}/events?since=${state.lastSeq}`);
  state.stream = es;
  state.lastFrameAt = Date.now();
  es.onopen = () => {
    state.lastFrameAt = Date.now();
    stopLease();
    setConn("", "已连接");
  };
  // 心跳判死（X2）：服务端每 15s 发 `heartbeat` data 帧；75s 没有任何帧 = 链路半开
  // （Wi-Fi 掉/运营商 NAT 超时），主动关掉走 onStreamDown，而不是等 EventSource 自己发现。
  state.frameWatchdog = setInterval(() => {
    if (state.stream !== es) return;
    if (Date.now() - state.lastFrameAt > FRAME_SILENCE_MS) {
      try { es.close(); } catch { /* ignore */ }
      if (state.stream === es) state.stream = null;
      onStreamDown(id);
    }
  }, FRAME_CHECK_MS);
  es.onerror = () => {
    // 内置重连会重复回放，这里一律关掉自己重开（同会话才重连）。
    try { es.close(); } catch { /* ignore */ }
    if (state.stream === es) state.stream = null;
    onStreamDown(id);
  };
  es.onmessage = (event) => {
    state.lastFrameAt = Date.now();
    let payload = null;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    const seq = Number(event.lastEventId);
    const hasSeq = Number.isFinite(seq) && seq > 0;
    if (state.awaitLive) {
      // 回放段：只推进游标，不渲染（它对应的是 /history 已经画过的东西）
      if (hasSeq && seq > state.lastSeq) state.lastSeq = seq;
      if (payload.type === "live") {
        applyLiveEpoch(payload);
        state.awaitLive = false;
      }
      return;
    }
    // 重连竞态下同一帧可能到两次：按 seq 单调去重
    if (hasSeq) {
      if (seq <= state.lastSeq) return;
      state.lastSeq = seq;
    }
    handleEvent(payload);
  };
}

/**
 * `live` 边界帧的 epoch 与本地不同 ⇒ 服务端换过 seq 命名空间（hub 重启 / 会话对象重建），
 * 把游标归零，否则后面 seq 更小的新事件会被去重丢掉（重启后网页里用户消息不出现）。
 */
function applyLiveEpoch(ev) {
  const next = ev?.epoch ?? null;
  if (next === state.epoch) return;
  state.epoch = next;
  state.lastSeq = 0;
}

function handleEvent(ev) {
  switch (ev.type) {
    case "live":
      // 重连时也会收到边界帧：epoch 变了就归零游标。
      applyLiveEpoch(ev);
      break;
    case "ready": {
      if (ev.session) applySession(ev.session);
      break;
    }
    case "user_message": {
      noteCurrentRead();
      state.items.push({ role: "user", text: ev.text ?? "", ts: ev.ts, el: null, refs: null, live: true });
      appendItemEl(state.items[state.items.length - 1]);
      // 刚建的空会话被抽屉隐了（服务端 `hide_empty=1`）：第一条消息落地就重拉一次列表，
      // 让它在工作区里出现（只重拉一次，不跟着每条消息刷）。
      if (state.sessionRowMissing) {
        state.sessionRowMissing = false;
        loadSessions().catch(() => {});
      }
      break;
    }
    case "assistant_start": {
      const item = ensureAssistant(ev);
      item.streaming = true;
      patchItem(item);
      setStreamingUi(true);
      break;
    }
    case "text_delta": {
      schedulePatch(textEvent(ev, "text", ev.delta, true));
      break;
    }
    case "text_end": {
      flushPatch(textEvent(ev, "text", ev.text));
      break;
    }
    case "thinking_delta": {
      schedulePatch(textEvent(ev, "thinking", ev.delta, true));
      break;
    }
    case "thinking_end": {
      flushPatch(textEvent(ev, "thinking", ev.text));
      break;
    }
    case "tool_call":
    case "tool_start":
    case "tool_progress":
    case "tool_end": {
      // 四类工具事件落到同一张卡（按 tool_use.id / blockIndex 归位），不按到达顺序叠卡
      upsertToolBlock(ev);
      // 子代理经 subagent 工具启动/收尾：徽标跟着工具事件走（5 s 节流，不会多打请求）
      refreshSubagents();
      break;
    }
    case "assistant_message": {
      const item = finalizeMessage(ensureAssistant(ev), ev);
      item.streaming = false;
      flushPatch(item);
      noteCurrentRead();
      // 本轮定稿 ⇒ 服务端多了一条 ai 检查点：重拉全局刻度（不占用贴底/跟随那条路径）
      loadMarks(state.sessionId).catch(() => {});
      // 轮次结束：贴底才收尾（走闸门，不再无条件跟随）
      relocateFor("turnEnd");
      break;
    }
    case "turn_end": {
      const item = lastAssistant();
      if (item && ev.usage) {
        item.usage = ev.usage;
        // 本轮速率要 `durationMs`：`src/pi-session.mjs` 的 turn_end 透传（服务端只增字段）
        if (ev.durationMs !== undefined && ev.durationMs !== null) item.durationMs = ev.durationMs;
        state.usage = ev.usage;
        patchItem(item);
      }
      break;
    }
    case "settled": {
      noteCurrentRead();
      const item = lastAssistant();
      if (item) {
        item.streaming = false;
        patchItem(item);
      }
      setStreamingUi(false);
      // 空轮收口（abort/没有 assistant_message）只到这里：必须在这里同步一次操作行，
      // 否则「撤回本轮」要等下一条消息的 flushPatch 才出现（用户报告的就是这个）。
      syncTurnActions();
      refreshStats();
      refreshSubagents();
      break;
    }
    case "status": {
      const busy = ev.status === "running" || ev.status === "thinking" || ev.status === "compacting";
      setConn(busy ? "busy" : "", busy ? `状态：${ev.status}` : "空闲");
      setStreamingUi(busy);
      break;
    }
    case "session_renamed": {
      if (ev.name) {
        $("session-title").textContent = ev.name;
        if (state.session) state.session.name = ev.name;
      }
      loadSessions().catch(() => {});
      break;
    }
    case "queue": {
      const n = (ev.steering?.length ?? 0) + (ev.followUp?.length ?? 0);
      setSubText(n ? `排队 ${n} 条` : "");
      break;
    }
    case "compaction_end": {
      toast("上下文已压缩");
      refreshStats();
      break;
    }
    case "ui_request": {
      renderUiRequest(ev);
      break;
    }
    case "ui_notify": {
      if (ev.message || ev.text) toast(ev.message ?? ev.text);
      break;
    }
    case "error": {
      toast(`会话错误：${ev.message ?? "未知"}`);
      break;
    }
    case "session_added": {
      // 新会话出现（`POST /v1/sessions` / handoff 首次 201 / fork 路由）：服务端广播
      // `{type:"session_added", session, lineage, parentSessionId, reason}`（契约 PLAN §3.2）。
      // 只**插入/置顶抽屉行**：不切会话、不碰 `#messages`（用户在读的位置必须原地不动）。
      const evRow = ev.session && typeof ev.session === "object" ? ev.session : null;
      if (!evRow?.id) break;
      const lineage = ev.lineage ?? evRow.lineage ?? null;
      const isNew = !state.sessions.some((r) => r.id === evRow.id);
      // 置顶能否真的排在组头由 groupSessions 的 updatedAt 降序决定：缺时间戳就补「现在」
      const row = { ...evRow, lineage, updatedAt: evRow.updatedAt ?? new Date().toISOString() };
      state.sessions = insertSessionRow(state.sessions, row);
      if (isNew) state.sessionTotal += 1;
      markNewRow(evRow.id);
      renderDrawer();
      if (ev.reason === "handoff") {
        const parentId = ev.parentSessionId ?? lineage?.parentId ?? null;
        toast(`交棒已建立：${rowLabel(parentId)} → ${rowLabel(evRow.id, evRow)}`);
      }
      break;
    }
    case "forked": {
      // 会话被分叉（本端或其他端发起）：服务端 rekey 了同一个对象并广播新 id，跟着切过去。
      // `forkSession()` 自己也调 openSession，两个入口用 state.sessionId 去重，不会双开。
      const nextId = ev.session?.id ?? ev.session?.sessionId;
      if (nextId && nextId !== state.sessionId) {
        loadSessions().catch(() => {});
        openSession(nextId).catch((err) => toast(`切到分叉会话失败：${err.message}`));
      }
      break;
    }
    case "closed": {
      setConn("off", "子进程已退出");
      setStreamingUi(false);
      break;
    }
    default:
      break;
  }
}

/**
 * 执行态 UI（F9）：发送键**始终**可见可点（agent 跑着也能发 = 服务端排队 follow-up），
 * 额外多出停止键。两键并存，不是以前那样 `hidden = busy` 互斥替换。
 * 一律只改 `hidden`，不碰 `state.stream`/正在流的消息。
 */
function setStreamingUi(busy) {
  state.streaming = busy;
  $("btn-send").hidden = false;
  $("btn-stop").hidden = !busy;
}

// ---------- UI 对话框（扩展 UI 桥） ----------

// 扩展对话框的兜底占位符：服务端（扩展）给了 ev.placeholder 就用它的；没给才用统一默认文案。
const UI_PLACEHOLDER_DEFAULT = { input: "输入…", editor: "输入多行文本…" };

function renderUiRequest(ev) {
  const box = $("ui-requests");
  const wrap = document.createElement("div");
  wrap.className = "ui-request";
  const title = document.createElement("div");
  title.textContent = ev.title || ev.message || "需要你的确认";
  wrap.append(title);
  const row = document.createElement("div");
  row.className = "row";
  const answer = async (payload) => {
    try {
      await api(`/v1/sessions/${state.sessionId}/ui/${ev.uiId}`, { method: "POST", body: payload });
      wrap.remove();
      if (!box.children.length) box.hidden = true;
    } catch (err) {
      toast(`回答失败：${err.message}`);
    }
  };
  const button = (label, payload, cls = "btn") => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = label;
    b.addEventListener("click", () => answer(payload));
    row.append(b);
  };

  if (ev.method === "select") {
    for (const option of ev.options ?? []) {
      const value = typeof option === "string" ? option : (option.value ?? option.label);
      button(typeof option === "string" ? option : (option.label ?? String(value)), { value: String(value) });
    }
  } else if (ev.method === "confirm") {
    button("确定", { confirmed: true }, "btn primary");
    button("取消", { confirmed: false });
  } else {
    // `editor` 是多行语义（pi 的 editor 请求），必须用 textarea；`input` 仍是单行。
    // 两者都优先用服务端给的 placeholder / prefill，只有 placeholder 缺省时才回退到统一文案。
    const multiline = ev.method === "editor";
    const input = document.createElement(multiline ? "textarea" : "input");
    if (multiline) input.rows = 8;
    else input.type = "text";
    input.placeholder = ev.placeholder || (multiline ? UI_PLACEHOLDER_DEFAULT.editor : UI_PLACEHOLDER_DEFAULT.input);
    input.value = ev.prefill ?? "";
    row.append(input);
    button("提交", null, "btn primary");
    row.lastChild.addEventListener("click", () => answer({ value: input.value }));
  }
  button("取消", { cancelled: true });
  wrap.append(row);
  box.hidden = false;
  box.append(wrap);
}

// ---------- 发送 / 附件 ----------

/**
 * 执行中发送方式（r11-boot-steer 契约 B）：`steer` = 立即插队（默认，pi TUI 原生语义），
 * `followUp` = 等这一轮说完再发（旧行为，留作显式切换）。
 * 服务端 `readStreamingBehavior` 只认这两个值；坏值/缺省一律按 steer。
 */
function normalizeStreamingSendMode(value) {
  return value === "followUp" ? "followUp" : "steer";
}

/** 把当前发送方式画到发送键左边的切换键上（文案与 aria-label 一起改，读屏可读）。 */
function renderSendMode() {
  const steer = state.streamingSendMode !== "followUp";
  const label = `运行中发送方式：${steer ? "插队" : "排队"}`;
  const btn = $("btn-send-mode");
  btn.textContent = steer ? "⇥ 插队" : "⏳ 排队";
  btn.setAttribute("aria-label", label);
  btn.title = `${label}（点一下改成${steer ? "排队" : "插队"}）`;
}

function toggleSendMode() {
  state.streamingSendMode = state.streamingSendMode === "followUp" ? "steer" : "followUp";
  store(STORE_KEYS.streamingSendMode, state.streamingSendMode);
  renderSendMode();
}

function autosize() {
  const el = $("prompt");
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
}

function renderAttachments() {
  const box = $("attachments");
  box.textContent = "";
  for (const [index, img] of state.images.entries()) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const thumb = document.createElement("img");
    thumb.src = `data:${img.mimeType};base64,${img.data}`;
    thumb.alt = "";
    const label = document.createElement("span");
    label.textContent = `图片 ${index + 1}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "✕";
    remove.addEventListener("click", () => {
      state.images.splice(index, 1);
      renderAttachments();
    });
    chip.append(thumb, label, remove);
    box.append(chip);
  }
  for (const [index, doc] of state.docs.entries()) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const label = document.createElement("span");
    label.textContent = doc.name;
    label.title = doc.path;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "✕";
    remove.addEventListener("click", () => {
      state.docs.splice(index, 1);
      renderAttachments();
    });
    chip.append(label, remove);
    box.append(chip);
  }
  box.hidden = !(state.images.length || state.docs.length);
}

/** 浏览器端压图：长边 1568 / JPEG 0.82，和手机客户端一致。 */
async function compressImage(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const dataUrl = canvas.toDataURL("image/jpeg", IMAGE_QUALITY);
  return { type: "image", mimeType: "image/jpeg", data: dataUrl.slice(dataUrl.indexOf(",") + 1) };
}

async function addImages(fileList) {
  for (const file of fileList) {
    if (state.images.length >= 4) {
      toast("最多 4 张图片");
      break;
    }
    try {
      state.images.push(await compressImage(file));
    } catch (err) {
      toast(`图片处理失败：${err.message}`);
    }
  }
  renderAttachments();
}

async function addDoc(file) {
  try {
    const payload = await api(`/v1/upload?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      raw: true,
      contentType: file.type || "application/octet-stream",
      body: await file.arrayBuffer(),
    });
    state.docs.push({ name: payload.name ?? file.name, path: payload.path });
    renderAttachments();
  } catch (err) {
    toast(`上传失败：${err.message}`);
  }
}

async function ensureSession() {
  if (state.sessionId) return state.sessionId;
  const cwd = store(STORE_KEYS.cwd) || "";
  if (!cwd) {
    openDrawer();
    toast("先选一个工作区并新建会话");
    throw new ApiError(400, "no_workspace", "先新建会话");
  }
  const data = await api("/v1/sessions", { method: "POST", body: { cwd } });
  await openSession(data.session.id);
  return data.session.id;
}

async function send() {
  const input = $("prompt");
  const text = input.value.trim();
  if (!text && !state.images.length && !state.docs.length) return;
  // pi 内置斜杠命令（native-slash-r1 §1.3）：在「建会话 / 加乐观气泡」**之前**分流，
  // 因为命令不是发给模型的用户消息。带图/附件时不当命令（/model 之类没法携带附件）。
  if (text && !state.images.length && !state.docs.length) {
    const route = nativeSlashRoute(text, await loadCommands());
    if (route) {
      await runNativeSlash(route, input);
      return;
    }
  }
  // 发送成功后要清的草稿键：ensureSession 新建会话时 state.draftKey 会换成新会话 id，
  // 所以这里先把「写字时那个键」记下来，两边都清。
  const sentDraftKey = state.draftKey;
  let finalText = text;
  for (const doc of state.docs) {
    finalText += `${finalText ? "\n\n" : ""}[附件] ${doc.path}`;
  }
  const images = state.images.slice();
  try {
    const id = await ensureSession();
    input.value = "";
    saveDraft(sentDraftKey, "");
    saveDraft(state.draftKey, "");
    hideSlash();
    autosize();
    state.images = [];
    state.docs = [];
    renderAttachments();
    // 用户自己发言 = 唯一无条件跟随的时机（F8）：强制贴底并滚到底，焦点回输入框（F7）
    state.pinned = true;
    scrollToBottom();
    input.focus();
    const body = { text: finalText };
    if (images.length) body.images = images;
    // F9 + r11 契约 B：执行中发送必须显式声明语义（服务端 readStreamingBehavior 只认 steer/followUp，
    // 不传就会被 pi 以 409 prompt_rejected 拒掉，W-VERIFY 实测）。默认插队，只显式「排队」时才用 followUp。
    if (state.streaming) {
      if (state.streamingSendMode === "followUp") body.streamingBehavior = "followUp";
      else body.streamingBehavior = "steer";
    }
    const data = await api(`/v1/sessions/${id}/prompt`, { method: "POST", body });
    // 执行中发送（F9 + r11 契约 B）：服务端按上面声明的方式插队/排队，UI 只提示一句，不改 streaming 也不清流
    if (data?.disposition === "queued") toast("已排队（正在生成）");
    setStreamingUi(true);
  } catch (err) {
    input.value = text;
    saveDraft(state.draftKey, text);
    toast(`发送失败：${err.message}`);
  }
}

/**
 * 执行内置命令（native-slash-r1 §1.3）。三条分支：
 * - unsupported：只 toast 服务端给的中文 hint，不发请求（也不弹错误横幅，命令没执行不算故障）；
 * - 无当前会话：toast「先新建会话再执行 /x」；
 * - supported：POST `/v1/sessions/:id/command`，结果按类型落地。
 */
async function runNativeSlash(route, input) {
  const parsed = route.parsed;
  const name = parsed.cmd.name;
  if (route.kind === "unsupported") {
    toast(parsed.cmd.hint || `/${name} 不能在网页上执行`);
    return;
  }
  if (name === "help") {
    // 本地渲染缓存的命令表，不必为了一个目录去拉起 pi
    toast(nativeHelpText(state.commands ?? []));
    return;
  }
  if (!state.sessionId) {
    toast(`先新建会话再执行 /${name}`);
    return;
  }
  const text = input.value.trim();
  const sentDraftKey = state.draftKey;
  try {
    const result = await api(`/v1/sessions/${state.sessionId}/command`, { method: "POST", body: { text } });
    input.value = "";
    saveDraft(sentDraftKey, "");
    saveDraft(state.draftKey, "");
    hideSlash();
    autosize();
    input.focus();
    await applyNativeResult(result, name);
  } catch (err) {
    // 400 的 code/hint 是契约（unsupported/invalid args）；hint 优于服务端 message
    toast(`/${name} 失败：${err.hint || err.message}`);
  }
}

/** 命令结果落地：text→剪贴板 / session→打开新会话 / path→下载 / stats→用量条 / 其余 toast。 */
async function applyNativeResult(result, name) {
  if (!result) return;
  const command = result.command || name;
  if (typeof result.text === "string" && result.text) {
    try {
      await navigator.clipboard.writeText(result.text);
      toast(result.message || "已复制最后一条回答");
    } catch {
      toast("复制失败（浏览器不允许）");
    }
    return;
  }
  if (result.session?.id || result.session?.sessionId) {
    const newId = result.session.id ?? result.session.sessionId;
    await loadSessions().catch(() => {});
    await openSession(newId);
    toast(result.message || "已新建会话");
    return;
  }
  if (result.path) {
    // /export：文件已经在服务端落盘，走现有 /v1/files 下载链路
    const res = await fetch(`/v1/files?path=${encodeURIComponent(result.path)}`, { credentials: "same-origin" });
    if (!res.ok) throw new Error(`下载失败 ${res.status}`);
    const fileName = result.path.split("/").pop() || "session.html";
    downloadBlob(await res.blob(), fileName);
    toast(result.message || `已导出 ${fileName}`);
    return;
  }
  if (result.stats) {
    applyStats(result.stats);
    toast(result.message || statsUsageRows(result.stats).map(([k, v]) => `${k} ${v}`).join(" · ") || "会话统计已更新");
    return;
  }
  if (command === "model" || command === "thinking" || command === "name") {
    await refreshAfterNativeStateChange(command, result);
    return;
  }
  toast(result.message || `/${command} 已执行`);
}

/** /model /thinking /name 改了会话状态：刷新选择器、标题、用量（都是现有函数，不新增状态源）。 */
async function refreshAfterNativeStateChange(command, result) {
  if (command === "name" && result.name) {
    $("session-title").textContent = result.name;
    $("session-title").title = result.name;
  }
  // 无参 `/model`：服务端回当前模型 + `list`（可选清单）；只 toast「当前模型 X」等于把清单丢了（V-2）。
  if (command === "model" && result.model) {
    const select = $("model-select");
    if (![...select.options].some((o) => o.value === result.model)) {
      select.append(new Option(result.model, result.model));
    }
    select.value = result.model;
  }
  // /state 带回模型别名、标题与推理强度：一次刷新覆盖三处展示
  await loadThinking(state.sessionId).catch(() => {});
  await refreshStats();
  loadSessions().catch(() => {});
  const modelList = command === "model" && !result.model ? result.list : null;
  toast(Array.isArray(modelList) && modelList.length ? nativeModelListText(result.message, modelList) : result.message || "已更新");
}

async function stop() {
  try {
    await api(`/v1/sessions/${state.sessionId}/abort`, { method: "POST", body: {} });
  } catch (err) {
    toast(`停止失败：${err.message}`);
  }
}

// ---------- 会话切换 ----------

/**
 * 顶栏 `#session-sub` 的状态文字。面包屑是它的**兄弟节点**（`#session-crumbs`），
 * 所以状态文字一律写 `#session-sub-text`，不能 `textContent =` 掉整行（那会把面包屑一起清掉）。
 */
function setSubText(text) {
  const el = $("session-sub-text");
  if (el) el.textContent = text ?? "";
}

/**
 * 顶栏血缘面包屑（r6-compat lane C-W）：`祖先 › 父 › 当前`，最多 3 段、更多祖先折叠成行首 `…`。
 * 父链完全由抽屉里已载入行的 `lineage.parentId` 走（`model.js#lineageCrumbs` 是纯函数），
 * 每段可点跳转（当前段是纯文本，不冒充链接）。没有父链 ⇒ 整块 `hidden`，不占行高。
 */
function renderSessionCrumbs() {
  const box = $("session-crumbs");
  if (!box) return;
  box.textContent = "";
  const crumbs = lineageCrumbs(state.sessionId, (id) => state.sessions.find((r) => r.id === id));
  box.hidden = crumbs.length === 0;
  if (!crumbs.length) return;
  crumbs.forEach((seg, i) => {
    if (i) box.append(document.createTextNode("›"));
    if (seg.ellipsis || !seg.id) {
      const dots = document.createElement("span");
      dots.className = "crumb-ellipsis";
      dots.textContent = seg.label;
      box.append(dots);
      return;
    }
    if (seg.current) {
      const cur = document.createElement("span");
      cur.className = "crumb current";
      cur.setAttribute("aria-current", "page");
      cur.textContent = seg.label;
      box.append(cur);
      return;
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "crumb";
    btn.dataset.crumbId = seg.id;
    btn.textContent = seg.label;
    btn.title = `跳到 ${seg.id}`;
    btn.addEventListener("click", () => {
      openSession(seg.id);
    });
    box.append(btn);
  });
}

function applySession(session) {
  state.session = session;
  const title = sessionTitle(session, state.sessionId);
  $("session-title").textContent = title;
  // 完整值放 title 属性（标题只显示人读的那段，hover 才能看到全路径/全 id）
  $("session-title").title = session?.name || session?.cwd || session?.id || session?.sessionId || state.sessionId || "";
  const parts = [];
  if (session?.cwd) parts.push(session.cwd);
  // live 快照的 model 是 `{provider,id}` 对象：直接拼字符串会渲染成 `[object Object]`（实测）
  const modelLabel = modelValueCandidates(session?.model)[0];
  if (modelLabel) parts.push(modelLabel);
  if (session?.status) parts.push(session.status);
  setSubText(parts.join(" · "));
  // 顶栏状态文字变了就顺手重算面包屑：父会话行可能刚随后台列表刷新到（crumbs 只读 `state.sessions`）
  renderSessionCrumbs();
  // 快照没有 model 时（`starting` 的新会话）再从历史消息里拿；都没有就显示「默认」，不停在「模型…」
  const model = pickSessionModel(session?.model, state.items);
  if (model) selectSessionModel($("model-select"), model);
  setModelPlaceholder($("model-select"), "默认");
}

/** 无模型时的占位文案：会话已打开就不再是「模型…」，而是这条会话在用的「默认」模型。 */
function setModelPlaceholder(select, text) {
  const option = select.querySelector('option[value=""]');
  if (option && option.textContent !== text) option.textContent = text;
}

/**
 * 会话模型落到 `#model-select`：
 * 1. 先按选项 value（`provider/id`）精确/按 id 部分匹配（历史行的 model 是裸 id）；
 * 2. 匹配不上就补一条「当前模型（不在列表）」选项 —— 用户要看到这条会话到底用什么模型，
 *    而不是停在「模型…」占位（R5 实测）。
 * @param {HTMLSelectElement} select
 * @param {string|{provider?:string,id?:string}} model
 */
function selectSessionModel(select, model) {
  select.querySelector('option[data-current="1"]')?.remove();
  const values = [...select.options].map((option) => option.value).filter((value) => value !== "");
  const matched = matchModelValue(values, model);
  if (matched !== null) {
    select.value = matched;
    return;
  }
  const label = typeof model === "object" ? [model.provider, model.id].filter(Boolean).join("/") : String(model);
  if (!label) return;
  const option = document.createElement("option");
  option.value = label;
  option.textContent = `${label}（不在列表）`;
  option.dataset.current = "1";
  select.append(option);
  select.value = label;
}

async function openSession(id) {
  state.sessionId = id;
  // 抽屉里没有这一行（刚建的空会话被隐藏 / 还没落盘）：消息落地后重拉一次列表（见 user_message）
  state.sessionRowMissing = !state.sessions.some((row) => row.id === id);
  // 草稿换成这条会话的副本（F7）：先把上一个键的输入落盘，再载入这里（新建的会话是空草稿）
  switchDraft(draftKeyOf(id, null));
  // 切换会话前清掉旧消息上的增量节流定时器（否则会把已经丢弃的 item 再 patch 一次）
  for (const it of state.items) if (it.flushTimer) clearTimeout(it.flushTimer);
  state.items = [];
  state.byKey.clear();
  state.cardByCallId.clear();
  state.historyRaw = [];
  state.historyTotal = 0;
  state.historyNextBefore = null;
  state.historyHasMore = false;
  state.historyLoadingOlder = false;
  // 刻度是「当前会话」的全局检查点：切会话先清空（旧会话的刻度比没有刻度更糟）
  state.marks = [];
  state.marksTruncated = false;
  progress.entryIndex = new Map();
  progressInvalidate();
  state.streaming = false;
  state.stats = null;
  state.usage = null;
  state.lastSeq = 0;
  state.epoch = null;
  state.awaitLive = true;
  state.slash = { open: false, items: [], active: 0, from: -1, to: -1 };
  hideSlash();
  setStreamingUi(false);
  $("session-title").textContent = id.slice(0, 8);
  $("session-title").title = id;
  setSubText("");
  renderSessionCrumbs();
  // 会话一打开就先把占位改成「默认」（F4）：`starting` 时 /state 可能还没 model，
  // 等状态/历史到了再由 applySession / 历史回填成真模型。
  setModelPlaceholder($("model-select"), "默认");
  $("session-actions").hidden = false;
  refreshLiveSettings();
  // 子代理徽标跟会话走：先清掉上一个会话的计数，再拉本会话的
  clearAgentBadge();
  refreshSubagents({ force: true });
  $("messages").textContent = "";
  renderHistoryMore();
  closeDrawer();
  store(STORE_KEYS.session, id);
  // 打开即已读（对齐安卓）：抽屉里这条的蓝点立刻消失
  markRead(id);
  renderDrawer();

  // 本地缓存先出内容（X5）：打开用过的会话不先白屏等网络；随后最新一页到了再合并覆盖。
  const cached = loadHistoryCache(id);
  if (cached.length) {
    state.historyRaw = cached;
    state.items = historyToItems(state.historyRaw);
    renderMessages();
  }

  try {
    const hist = await api(historyPageQuery(id, null, HISTORY_PAGE_SIZE));
    const fresh = hist?.messages ?? [];
    if (!state.historyRaw.length) {
      state.historyRaw = fresh;
    } else {
      // 缓存通常比这一页更长（之前往上翻过）：保留更早前缀，重叠段用服务端最新覆盖。
      state.historyRaw = mergeNewestPage(state.historyRaw, fresh);
    }
    state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : state.historyRaw.length;
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(state.historyRaw);
    state.historyHasMore = state.historyRaw.length < state.historyTotal;
    // 载入最新一页时用户没在读旧页（刚打开）：整屏重画并贴底。
    state.items = historyToItems(state.historyRaw);
    renderMessages();
    renderHistoryMore();
    saveHistoryCache(id, state.historyRaw);
    // 历史里最后一条 assistant 带 model 就选上（/state 拿不到时的补路，F4）
    const model = pickSessionModel(state.session?.model, state.items);
    if (model) selectSessionModel($("model-select"), model);
  } catch (err) {
    // 有缓存就继续用缓存，只是提示拿不到最新（不让整屏变空）。
    toast(`历史加载失败：${err.message}`);
  }
  connectStream();
  refreshStats();
  loadThinking(id).catch(() => {});
  // 全局检查点（刻度）：与历史分页并行拉，晚到也不影响首屏
  loadMarks(id).catch(() => {});
  // 会话列表不在这里重拉：start() 已经拉过，改名/新建走 session_renamed 事件与对应入口。
}

// ---------- 历史分页 / 本地缓存（X5） ----------

function loadHistoryCache(id) {
  try {
    const raw = store(historyCacheKey(id));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.messages)) return [];
    if (historyCacheExpired(parsed.at, Date.now(), HISTORY_CACHE_TTL_MS)) {
      unstore(historyCacheKey(id));
      return [];
    }
    return parsed.messages;
  } catch {
    return [];
  }
}

function saveHistoryCache(id, messages) {
  if (!id || !Array.isArray(messages) || !messages.length) return;
  try {
    // 只留尾部（最新）HISTORY_CACHE_MAX 条：往上翻过很多页也不至于把 localStorage 写爆。
    store(historyCacheKey(id), JSON.stringify({ at: Date.now(), messages: messages.slice(-HISTORY_CACHE_MAX) }));
  } catch {
    // 配额满/隐私模式：缓存是增强，不阻塞主流程
  }
}

function clearHistoryCaches() {
  let removed = 0;
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(HISTORY_CACHE_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      localStorage.removeItem(key);
      removed += 1;
    }
  } catch {
    // 隐私模式：没得清
  }
  return removed;
}

/** 「加载更早」：按最旧一条的 entryId 拉上一页，prepend 后锚定当前阅读位置。 */
async function loadOlderHistory() {
  const id = state.sessionId;
  if (!id || state.historyLoadingOlder || !state.historyHasMore) return;
  state.historyLoadingOlder = true;
  renderHistoryMore();
  // 先记锚点再改 DOM：prepend 后把视口顶部那条消息贴回原位置。
  const anchor = captureScrollAnchor();
  try {
    const before = state.historyNextBefore || oldestEntryId(state.historyRaw);
    const hist = before
      ? await api(historyPageQuery(id, before, HISTORY_PAGE_SIZE))
      : await api(historyPageQuery(id, null, 0)); // 老消息没 entryId：退回全量，诚实降级
    const older = hist?.messages ?? [];
    state.historyRaw = before ? mergeOlderPage(older, state.historyRaw) : older;
    state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : state.historyRaw.length;
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(state.historyRaw);
    state.historyHasMore = state.historyRaw.length < state.historyTotal;
    renderHistoryPreservingLive({ keepScroll: true });
    restoreScrollAnchor(anchor);
    saveHistoryCache(id, state.historyRaw);
  } catch (err) {
    if (err.code === "stale_history_cursor") {
      // 会话被压缩/分叉后游标失效：清空重拉最新一页（不装作「没有更早」）。
      toast("历史游标已失效，正在重新加载");
      unstore(historyCacheKey(id));
      state.historyRaw = [];
      state.historyNextBefore = null;
      await openSession(id);
      return;
    }
    showError(`加载更早失败：${err.message}`);
  } finally {
    state.historyLoadingOlder = false;
    renderHistoryMore();
  }
}

/** 重画历史但保留流式/live 追加项（用户上翻时可能在生成），并可用 keepScroll 保住阅读位置。 */
function renderHistoryPreservingLive({ keepScroll = false } = {}) {
  const live = state.items.filter((it) => it.live);
  state.items = historyToItems(state.historyRaw).concat(live);
  renderMessages({ keepScroll });
}

function renderHistoryMore() {
  const wrap = $("history-more");
  if (!wrap) return;
  const more = Boolean(state.sessionId) && state.historyHasMore && state.historyRaw.length > 0;
  wrap.hidden = !more;
  const btn = $("btn-load-history");
  if (!btn) return;
  btn.disabled = state.historyLoadingOlder;
  btn.textContent = state.historyLoadingOlder
    ? "加载中…"
    : `加载更早（${state.historyRaw.length}/${state.historyTotal}）`;
}

async function loadThinking(id) {
  // 必须先问 /state：`GET /v1/sessions/:id/thinking` 走 requireLive ⇒ 非 live 会话会被**spawn** 出来，
  // 只为读一个档位列表就起一个 pi 子进程（占 MAX_LIVE 槽、抢会话锁），绝不划算。所以保持串行。
  const info = await api(`/v1/sessions/${id}/state`).catch(() => null);
  // 非 live 会话不会收到 SSE `ready` 帧（那一帧只在 spawn 时发），模型/工作区展示
  // 只能靠这里补：不补就留在「模型…」占位（R5 实测）。已打开的会话幂等。
  if (info?.state) applySession(info.state);
  const live = info?.live === true;
  const data = live ? await api(`/v1/sessions/${id}/thinking`) : await api("/v1/thinking");
  state.levels = data?.levels ?? [];
  state.level = data?.level ?? null;
  const select = $("thinking-select");
  select.textContent = "";
  for (const level of state.levels) {
    const option = document.createElement("option");
    // value 保持原始 level（POST /thinking 认它）；只把 label 本地化成 关/极简/低/中/高
    option.value = level;
    option.textContent = thinkingLevelLabel(level);
    select.append(option);
  }
  if (state.level) select.value = state.level;
}

async function loadModels() {
  try {
    const data = await api("/v1/models");
    state.models = data?.models ?? [];
  } catch {
    state.models = [];
  }
  for (const id of ["model-select", "new-model"]) {
    const select = $(id);
    select.textContent = "";
    select.append(new Option(id === "new-model" ? "默认" : "模型…", ""));
    for (const model of state.models) {
      const value = `${model.provider}/${model.id}`;
      select.append(new Option(model.name || model.id, value));
    }
  }
}

// ---------- slash 命令补全（GET /v1/commands）----------

async function loadCommands() {
  if (state.commands) return state.commands;
  // 客户端缓存 5 min（与 hub 自己的服务端缓存同量级），存在 localStorage 跨刷新复用
  try {
    const raw = store(STORE_KEYS.commands);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.at && Date.now() - parsed.at < COMMAND_TTL_MS && Array.isArray(parsed.items)) {
        state.commands = parsed.items;
        return state.commands;
      }
    }
  } catch {
    // 坏缓存当作没有
  }
  try {
    const data = await api("/v1/commands");
    state.commands = data?.commands ?? [];
    store(STORE_KEYS.commands, JSON.stringify({ at: Date.now(), items: state.commands }));
  } catch {
    state.commands = [];
  }
  return state.commands;
}

function hideSlash() {
  state.slash = { open: false, items: [], active: 0, from: -1, to: -1 };
  const box = $("slash");
  if (box) {
    box.hidden = true;
    box.textContent = "";
  }
}

/** 光标前的 `/token` → 候选列表；只在行首或空白后的 `/` 触发，避免 URL/路径误弹。 */
function updateSlash() {
  const ta = $("prompt");
  const pos = ta.selectionStart ?? ta.value.length;
  const head = ta.value.slice(0, pos);
  const match = /(^|\s)\/([A-Za-z0-9_:.-]*)$/.exec(head);
  if (!match) return hideSlash();
  const all = state.commands ?? [];
  if (!all.length) return hideSlash();
  // 只列可执行的命令（unsupported 的 builtin 不占候选位），与安卓 NativeSlash.slashCandidates 同口径
  const items = slashCandidates(all, match[2]);
  if (!items.length) return hideSlash();
  const from = pos - match[2].length - 1;
  renderSlash(items, from, pos);
}

function renderSlash(items, from, to) {
  const box = $("slash");
  box.textContent = "";
  state.slash = { open: true, items, active: 0, from, to };
  items.forEach((cmd, index) => {
    const row = document.createElement("div");
    row.className = `slash-item${index === 0 ? " active" : ""}`;
    row.setAttribute("role", "option");
    row.dataset.index = String(index);
    const name = document.createElement("span");
    name.className = "slash-name";
    name.textContent = `/${String(cmd?.name ?? "").replace(/^\//, "")}`;
    const src = document.createElement("span");
    src.className = "slash-src";
    src.textContent = slashSourceLabel(cmd?.source);
    const desc = document.createElement("span");
    desc.className = "slash-desc";
    desc.textContent = cmd?.description ?? "";
    row.append(name, src, desc);
    // mousedown 而不是 click：click 前 texarea 会先失焦，选区就没了
    row.addEventListener("mousedown", (event) => {
      event.preventDefault();
      applySlash(index);
    });
    box.append(row);
  });
  box.hidden = false;
}

function moveSlash(delta) {
  const s = state.slash;
  if (!s.open || !s.items.length) return;
  s.active = (s.active + delta + s.items.length) % s.items.length;
  const rows = $("slash").children;
  for (let i = 0; i < rows.length; i += 1) rows[i].classList.toggle("active", i === s.active);
}

function applySlash(index) {
  const s = state.slash;
  const cmd = s.items[index ?? s.active];
  if (!cmd) return;
  const ta = $("prompt");
  const inserted = `/${String(cmd.name ?? "").replace(/^\//, "")} `;
  ta.value = ta.value.slice(0, s.from) + inserted + ta.value.slice(s.to);
  const caret = s.from + inserted.length;
  ta.setSelectionRange(caret, caret);
  hideSlash();
  autosize();
  ta.focus();
}

// ---------- 分叉 / 导出 ----------

/** 这条 assistant 消息之前最后一个 user 消息的序号（0 基，即 fork 的 userIndex）。 */
function userIndexFor(item) {
  let index = -1;
  for (const it of state.items) {
    if (it === item) return index;
    if (it.role === "user") index += 1;
  }
  return index;
}

/**
 * 分叉会话。
 * @param {{id?:string, item?:any|null, clone?:boolean}} [opts]
 *   `id` 缺省 = 当前会话（顶栏 ⋯ 行为不变）；`item` 只能是当前会话里的消息
 *   （`userIndex` 只对本会话有意义）；`clone=false` 且没给 `item` 时无法定位分叉点。
 * 服务端 `POST /v1/sessions/:id/fork` 走 `requireLive()`：对非当前/非 live 会话会 spawn pi 子进程。
 */
async function forkSession({ id = state.sessionId, item = null, clone = false } = {}) {
  if (!id) return;
  const userIndex = item ? userIndexFor(item) : -1;
  if (!clone && userIndex < 0) {
    toast("这条回答之前没有用户消息，无法分叉");
    return;
  }
  try {
    const body = clone ? { clone: true } : { userIndex };
    const data = await api(`/v1/sessions/${encodeURIComponent(id)}/fork`, { method: "POST", body });
    if (data?.cancelled) {
      toast("已取消分叉");
      return;
    }
    // 服务端快照的主键是 `id`（会话行/`/v1/sessions` 同一口径）；`sessionId` 只作老版本的兼容回退。
    const nextId = data?.session?.id ?? data?.session?.sessionId ?? null;
    if (!nextId) {
      toast("分叉失败：服务端没返回新会话");
      return;
    }
    await loadSessions().catch(() => {});
    if (state.sessionId !== nextId) await openSession(nextId);
    // 非 clone 时服务端回传被分叉的那条 user 文本：回填输入框方便改完重问
    if (!clone && data.text) {
      $("prompt").value = data.text;
      saveDraft(state.draftKey, data.text);
      autosize();
      $("prompt").focus();
    }
    toast("已分叉到新会话");
  } catch (err) {
    showError(`分叉失败：${err.message}`);
  }
}

/** 生成导出文件并取回 blob + 文件名（导出与分享共用同一条链路）。`id` 缺省 = 当前会话。 */
async function fetchExport(id = state.sessionId) {
  if (!id) throw new Error("没有会话");
  const data = await api(`/v1/sessions/${encodeURIComponent(id)}/export`, { method: "POST", body: {} });
  const res = await fetch(`/v1/files?path=${encodeURIComponent(data.path)}`, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`下载失败 ${res.status}`);
  const blob = await res.blob();
  const name = data.path.split("/").pop() || "session.html";
  return { blob, name };
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** 导出指定会话（缺省 = 当前会话）。服务端 `/export` 走 `requireLive()`：非 live 会话会 spawn pi 子进程。 */
async function exportSession(id = state.sessionId) {
  if (!id) return;
  try {
    const { blob, name } = await fetchExport(id);
    downloadBlob(blob, name);
    toast(`已导出 ${name}`);
  } catch (err) {
    showError(`导出失败：${err.message}`);
  }
}

/**
 * 分享指定会话（缺省 = 当前会话）：对齐安卓 H2（导出 HTML → 系统分享；不支持 Web Share 就下载）。
 * 标题从会话列表里按 id 取（非当前会话没有 `state.session`）。
 */
async function shareSession(id = state.sessionId) {
  if (!id) return;
  try {
    const { blob, name } = await fetchExport(id);
    const row = state.sessions.find((s) => s.id === id);
    const title = row?.name || sessionTitle(id === state.sessionId ? state.session : null, id);
    const file = new File([blob], name, { type: blob.type || "text/html" });
    if (navigator.canShare?.({ files: [file] }) && navigator.share) {
      await navigator.share({ files: [file], title: `分享会话：${title}` });
      return;
    }
    downloadBlob(blob, name);
    toast("当前浏览器不支持系统分享，已下载 HTML");
  } catch (err) {
    // 用户取消系统分享不算错误
    if (err?.name === "AbortError") return;
    showError(`分享失败：${err.message}`);
  }
}

async function loadCsrf() {
  try {
    const data = await api("/v1/web/csrf");
    state.csrf = data?.csrf ?? null;
  } catch {
    state.csrf = null;
  }
}

// ---------- 界面切换 ----------

function toast(message) {
  const box = $("toast");
  box.textContent = message;
  // /help 是多行目录：默认 pill 样式会把换行挤成一行
  const multiline = String(message).includes("\n");
  box.style.whiteSpace = multiline ? "pre-line" : "";
  box.style.borderRadius = multiline ? "14px" : "";
  box.style.textAlign = multiline ? "left" : "";
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    box.hidden = true;
  }, 3200);
}

/**
 * 常驻错误横幅（P1-9）：3.2s toast 一闪就没、错误的 `message` 根本没机会读。
 * 横幅不自动消失（保留手动关闭 ✕），位置在顶栏下方，不遮输入框。
 */
function showError(message) {
  $("error-banner-text").textContent = message;
  $("error-banner").hidden = false;
}

function hideError() {
  $("error-banner").hidden = true;
}

/** 只让抽屉可见（数据已经在 state 里），不重新拉列表。 */
function showDrawer() {
  $("drawer").hidden = false;
  $("scrim").hidden = false;
  // 窄屏抽屉的开关语义也落在同一个 ☰ 上（宽屏由 applySidebarCollapsed 管折叠态）
  if (!isWideScreen()) $("btn-drawer")?.setAttribute("aria-expanded", "true");
}

/**
 * 桌面侧栏折叠态落到 DOM：`body.sidebar-collapsed` 只在 `@media (min-width:900px)`
 * 里生效（窄屏抽屉的 hidden/scrim 语义一点不动）；两个按钮的 aria-expanded 跟着走。
 */
function applySidebarCollapsed() {
  // 折叠/展开会把锚点按钮自己藏起来（rail ⋯ ↔ 顶栏 ⋯），菜单得跟着消失
  closeAnchoredMenu();
  document.body.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
  // 唯一的开关：宽屏看折叠态，窄屏看抽屉是否真的开着（跨断点 resize 时两者会切换）
  const expanded = isWideScreen() ? !state.sidebarCollapsed : !$("drawer").hidden;
  $("btn-drawer")?.setAttribute("aria-expanded", String(expanded));
  applyTopbarChrome();
}

/**
 * 侧栏开关的唯一入口：`#btn-drawer`（☰，fixed；宽屏在内容区顶栏行，窄屏在抽屉头左侧同一行）。
 * 用户 2026-12-10 提「功能相近的放一起」——抽屉头的 ‹ 与图标栏的 🔍 已删：
 * 收起 = 同一个 ☰，搜索 = 展开列表里的搜索框（`Ctrl/⌘+K` 仍直达）。
 * - 宽屏折叠态：图标栏接管 ＋/⋯ ⇒ 顶栏 ＋/⋯ 让位（`hidden`）。
 * - <900px：图标栏 CSS `display:none`（不在 tab 序列），顶栏保留 ＋/⋯。
 * 用 `hidden` 属性而不是 CSS 遮盖，保证「看不见 = 不可点 = 不可 tab」。
 */
function applyTopbarChrome() {
  const railOnly = isWideScreen() && state.sidebarCollapsed;
  for (const id of ["btn-new", "btn-menu"]) {
    const el = $(id);
    if (el) el.hidden = railOnly;
  }
}

/**
 * 记「视口顶部第一条消息」的锚：`{entryId, index, offsetPx}`（offsetPx = 它距滚动容器顶的距离，本地 px）。
 *
 * **不能存 DOM 元素**：`renderMessages` 会把整棵子树换掉，旧元素脱离文档后 rect 全 0，
 * 恢复时算出的 drift 是负数 ⇒ 视野上移进刚 prepend 的旧内容（AUDIT W5/S1，用户报的「焦点跳变」）。
 * 身份用 `entryId`（`blocksToItems` 带进 item），老消息没有 id 时退回下标。
 */
function captureScrollAnchor() {
  const box = $("messages");
  if (!box) return null;
  const boxRect = box.getBoundingClientRect();
  const scale = box.clientHeight > 0 && boxRect.height > 0 ? boxRect.height / box.clientHeight : 1;
  const top = boxRect.top;
  const index = state.items.findIndex((item) => item.el && item.el.getBoundingClientRect().bottom > top + 1);
  if (index < 0) return null;
  const item = state.items[index];
  return {
    entryId: item.entryId ?? null,
    index,
    offsetPx: (item.el.getBoundingClientRect().top - top) / scale,
  };
}

/**
 * 重画后按**新**元素恢复锚点：先按 `entryId` 认身份，认不到（该条没有 id）才退回按旧下标取新 item。
 * 内容真的被换掉了（压缩/分叉/整页替换）就不猜 scrollTop —— 只记一条审计日志，绝不硬补。
 */
function restoreScrollAnchor(anchor) {
  if (!anchor) return;
  const box = $("messages");
  if (!box) return;
  let item = anchor.entryId ? state.items.find((it) => it.entryId === anchor.entryId) : null;
  if (!item) item = state.items[anchor.index] ?? null;
  if (!item?.el) {
    console.warn("[pi-hub] prepend 锚点丢失（entryId/下标都没命中），跳过滚动恢复", anchor);
    return;
  }
  const boxRect = box.getBoundingClientRect();
  const scale = box.clientHeight > 0 && boxRect.height > 0 ? boxRect.height / box.clientHeight : 1;
  const drift = (item.el.getBoundingClientRect().top - boxRect.top) / scale - anchor.offsetPx;
  if (Math.abs(drift) > 0.5) box.scrollTop += drift;
}

// ---------- 设置面（X4：字号 / 主题 / 本地缓存 / 服务端地址） ----------

function applyTheme() {
  const mode = normalizeTheme(store(STORE_KEYS.theme));
  document.documentElement.dataset.theme = mode;
}

function applyFontScale() {
  const mode = normalizeFontScale(store(STORE_KEYS.fontScale));
  document.documentElement.dataset.font = mode;
  document.documentElement.style.setProperty("--message-zoom", String(fontScaleZoom(mode)));
  // 字号档位改的是 .messages 的 zoom：行高跟着变，高度表与轨道位置都要重量
  progressRemeasure();
}

function historyCacheStats() {
  let count = 0;
  let bytes = 0;
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(HISTORY_CACHE_PREFIX)) continue;
      count += 1;
      bytes += (localStorage.getItem(key) || "").length;
    }
  } catch {
    // 隐私模式
  }
  return { count, bytes };
}

function formatBytes(bytes) {
  const v = Number(bytes) || 0;
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(0)} KB`;
  return `${v} B`;
}

function buildChips(container, choices, current, onPick) {
  container.textContent = "";
  for (const [value, label] of choices) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip" + (value === current ? " active" : "");
    chip.dataset.value = value;
    chip.textContent = label;
    chip.setAttribute("aria-pressed", value === current ? "true" : "false");
    chip.addEventListener("click", () => onPick(value));
    container.append(chip);
  }
}

function renderSettings() {
  buildChips($("font-scale-chips"), FONT_SCALE_CHOICES, normalizeFontScale(store(STORE_KEYS.fontScale)), (value) => {
    store(STORE_KEYS.fontScale, value);
    applyFontScale();
    renderSettings();
  });
  buildChips($("theme-chips"), THEME_CHOICES, normalizeTheme(store(STORE_KEYS.theme)), (value) => {
    store(STORE_KEYS.theme, value);
    applyTheme();
    renderSettings();
  });
  $("settings-origin").textContent = `当前：${location.origin}`;
  const stats = historyCacheStats();
  $("settings-cache").textContent = stats.count
    ? `已缓存 ${stats.count} 个会话历史 · ${formatBytes(stats.bytes)}`
    : "还没有本地缓存的会话历史";
  renderServerInfo();
}

/**
 * 设置面板「关于 / 服务端」（只读）：版本 / 运行时长 / 监听地址 / live 与中断会话数，
 * 全部来自 `/v1/update` 与 `/v1/health` 字段；写操作（重启/更新）只在手机 App 与 CLI 里做。
 */
async function renderServerInfo() {
  const line = $("settings-server");
  const title = $("settings-notes-title");
  const list = $("settings-notes");
  line.textContent = "读取服务端信息…";
  title.textContent = "";
  fillNotes(list, []);
  try {
    const [update, health] = await Promise.all([api("/v1/update").catch(() => null), api("/v1/health").catch(() => null)]);
    const view = releaseView(update, health);
    const parts = [`服务端 v${view.version ?? "?"}`];
    const uptime = formatUptime(view.startedAt);
    if (uptime) parts.push(`已运行 ${uptime}`);
    if (view.listen?.host) parts.push(`监听 ${view.listen.host}:${view.listen.port ?? "?"}`);
    if (view.liveSessions !== null) parts.push(`${view.liveSessions} 个 live 会话`);
    if (view.interrupted !== null) parts.push(`上次重启中断 ${view.interrupted} 个`);
    line.textContent = parts.join(" · ");
    // 本版更新段直接用 `/v1/update` 的 server.currentNotes（旧服务端没有它就只显示版本号）。
    const currentNotes = update?.server?.currentNotes ?? null;
    title.textContent = currentNotes
      ? `本版更新（v${currentNotes.version}${currentNotes.date ? ` — ${currentNotes.date}` : ""}）`
      : `本版更新${view.version ? `（v${view.version}）` : ""}`;
    fillNotes(list, currentNotes?.items ?? view.items);
  } catch {
    line.textContent = "服务端信息读取失败（可能是旧版服务端，升级后可见）";
  }
}

// ---------- 服务端设置：同时存活会话上限（settings.json / PI_HUB_MAX_LIVE） ----------

const MAX_LIVE_SOURCE_LABEL = { settings: "settings.json", env: "PI_HUB_MAX_LIVE", default: "默认值" };
/** 上次问 /v1/settings 的时间：会话栏徽标按需刷新，不跟着每条事件抖。 */
let liveLimitAt = 0;

/** 把 /v1/settings 的视图落到会话栏徽标 + 设置面板（两处读同一份数据，不各算一套）。 */
function applyLiveLimit(view) {
  if (!view?.effective) return;
  const cap = Number(view.effective.value);
  const count = Number(view.live?.count ?? 0);
  const slot = $("live-slot");
  if (slot) {
    slot.hidden = !state.sessionId;
    slot.textContent = `${count}/${cap}`;
    slot.title = `活跃会话 ${count}/${cap}：点开看是哪几个；上限来源：${MAX_LIVE_SOURCE_LABEL[view.effective.source] ?? view.effective.source}`;
    slot.setAttribute("aria-label", `活跃会话 ${count}/${cap}（上限 ${cap}），点开看清单`);
    slot.classList.toggle("full", count >= cap);
  }
  const status = $("settings-maxlive-status");
  if (status) {
    const source = MAX_LIVE_SOURCE_LABEL[view.effective.source] ?? view.effective.source;
    const err = view.error ? ` · WARN ${view.error}` : "";
    status.textContent = `当前生效 ${cap}（来源：${source}）· 已用 ${count}/${cap} · 文件：${view.file ?? "settings.json"}${err}`;
  }
  const input = $("settings-maxlive-input");
  if (input && document.activeElement !== input) input.value = String(cap);
}

/** 活跃会话清单（N/M 徽标的弹层）：把「数字」变成「哪几个」，行可点直接跳过去。 */
function liveRowState(row) {
  const busy = row.isStreaming || row.isCompacting || row.status === "running" || row.status === "thinking";
  return busy ? "生成中" : "运行中";
}

function renderLiveMenu(rows) {
  const list = $("live-menu-list");
  list.textContent = "";
  const live = Array.isArray(rows) ? rows : [];
  $("live-menu-count").textContent = live.length ? `（${live.length}）` : "";
  if (!live.length) {
    const empty = document.createElement("div");
    empty.className = "live-menu-empty";
    empty.textContent = "当前没有存活的会话进程";
    list.append(empty);
    return;
  }
  for (const row of live) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "live-menu-item" + (row.id === state.sessionId ? " active" : "");
    const dot = document.createElement("span");
    dot.className = "live-dot" + (liveRowState(row) === "生成中" ? " busy" : "");
    const body = document.createElement("span");
    body.className = "live-menu-body";
    const name = document.createElement("span");
    name.className = "live-menu-name";
    name.textContent =
      row.name ||
      row.firstUserText ||
      String(row.cwd ?? "").split("/").filter(Boolean).pop() ||
      row.id.slice(0, 8);
    const meta = document.createElement("span");
    meta.className = "live-menu-meta";
    meta.textContent = [liveRowState(row), row.cwd].filter(Boolean).join(" · ");
    body.append(name, meta);
    item.append(dot, body);
    item.title = `${name.textContent}（${row.id}）`;
    item.addEventListener("click", () => {
      closeAnchoredMenu();
      openSession(row.id);
    });
    list.append(item);
  }
}

async function toggleLiveMenu(anchor) {
  const menu = $("live-menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) {
    closeAnchoredMenu();
    return;
  }
  $("live-menu-count").textContent = "";
  $("live-menu-list").textContent = "读取中…";
  openMenuAt(menu, anchor);
  try {
    const data = await api("/v1/sessions?live=1");
    // 请求途中菜单可能被关掉/改挂：只在它还挂在同一个锚点上时落内容
    if (anchoredMenu.el === menu && anchoredMenu.anchor === anchor) {
      renderLiveMenu(data?.sessions ?? []);
      // 落点是在「读取中…」的尺寸上算的：内容真填进来后重量一次，避免长清单溢出视口
      openMenuAt(menu, anchor);
    }
  } catch (err) {
    if (anchoredMenu.el === menu) $("live-menu-list").textContent = `读取失败：${err.message}`;
  }
}

async function refreshLiveSettings({ force = false } = {}) {
  if (!state.sessionId && !force) return null;
  if (!force && Date.now() - liveLimitAt < 5000) return null;
  liveLimitAt = Date.now();
  try {
    const view = await api("/v1/settings");
    applyLiveLimit(view);
    return view;
  } catch {
    // 旧服务端没有这个路由：徽标保持隐藏，不影响聊天
    const slot = $("live-slot");
    if (slot) slot.hidden = true;
    return null;
  }
}

// ---------- 子代理徽标 / 面板（r7-subagent-panel V1+V2） ----------

/** 同一个会话的 `GET /v1/subagents` 最短间隔（多端同时刷新不去掉 RPC；与 live 徽标同口径）。 */
const SUBAGENT_POLL_MS = 5000;
/** 面板一次最多列多少条（服务端默认 20、上限 100；面板要能一眼看到一屏之上，取 50）。 */
const SUBAGENT_PANEL_LIMIT = 50;
/** 上次问 `/v1/subagents` 的时间（毫秒）：徽标不跟着每条事件抖。 */
let subagentAt = 0;

/** 把 `/v1/subagents`（V1 字段）落到会话栏徽标；`total` 为 0 / 旧服务端缺字段 ⇒ 隐藏。 */
function applyAgentBadge(view) {
  const slot = $("agent-slot");
  if (!slot) return;
  const text = subagentBadgeText(view);
  slot.hidden = !state.sessionId || !text;
  slot.textContent = text;
  if (!text) return;
  const total = Number(view.total);
  const active = Number(view.active) || 0;
  const states = view.states && typeof view.states === "object" ? view.states : {};
  const detail = Object.entries(states)
    .filter(([, n]) => Number(n) > 0)
    .map(([name, n]) => `${name} ${n}`)
    .join(" · ");
  slot.title = `子代理 ${total} 个（活跃 ${active}）${detail ? `：${detail}` : ""}；点开看清单`;
  slot.setAttribute("aria-label", `子代理 ${total} 个（活跃 ${active}），点开看清单`);
}

/** 切会话 / 退出登录时清徽标：旧会话的计数不能留在新会话头上。 */
function clearAgentBadge() {
  const slot = $("agent-slot");
  if (!slot) return;
  slot.hidden = true;
  slot.textContent = "";
  slot.removeAttribute("title");
  slot.removeAttribute("aria-label");
}

/**
 * 徽标数据：`GET /v1/subagents?session=`（V1）。5 s 节流 + 旧服务端 404/缺字段静默降级
 * （结构照 `refreshLiveSettings`）。请求途中切了会话就丢弃回包。
 */
async function refreshSubagents({ force = false } = {}) {
  const id = state.sessionId;
  if (!id) return null;
  if (!force && Date.now() - subagentAt < SUBAGENT_POLL_MS) return null;
  subagentAt = Date.now();
  try {
    const view = await api(`/v1/subagents?session=${encodeURIComponent(id)}`);
    if (state.sessionId !== id) return null;
    applyAgentBadge(view);
    return view;
  } catch {
    // 旧服务端没有这条路由（404）/ 响应缺字段：徽标保持隐藏，不影响聊天
    if (state.sessionId === id) clearAgentBadge();
    return null;
  }
}

/** 面板里的提示行（无清单 / 无法枚举）：不用空面板。 */
function renderAgentPanelEmpty(text) {
  const list = $("agent-panel-list");
  list.textContent = "";
  const empty = document.createElement("div");
  empty.className = "live-menu-empty";
  empty.textContent = text;
  list.append(empty);
}

/** 把 `/v1/subagents?agents=1` 画进 #agent-panel（行文案全部来自 model.js#subagentPanelView）。 */
function renderAgentPanel(data) {
  const view = subagentPanelView(data);
  $("agent-panel-count").textContent =
    view.unavailable || view.empty ? "" : `（${view.rows.length}${view.truncated ? "+" : ""}）`;
  if (view.unavailable) {
    renderAgentPanelEmpty("当前服务端无法枚举子代理（旧版 hub，升级后可见）");
    return;
  }
  if (view.empty) {
    renderAgentPanelEmpty("暂无子代理");
    return;
  }
  const list = $("agent-panel-list");
  list.textContent = "";
  for (const row of view.rows) {
    const item = document.createElement("div");
    item.className = "agent-row";
    item.title = row.runId || row.label;
    const top = document.createElement("div");
    top.className = "agent-row-top";
    const label = document.createElement("span");
    label.className = "agent-row-label";
    label.textContent = row.label;
    const state = document.createElement("span");
    // 状态值原样显示（running/queued/complete/failed…）：不翻译，免得与服务端对不上号
    state.className = "agent-row-state" + (row.state === SUBAGENT_FAILURE_STATE ? " failed" : "");
    state.textContent = row.state;
    top.append(label, state);
    const meta = document.createElement("div");
    meta.className = "agent-row-meta";
    meta.textContent = [row.agent, row.durationText, row.toolsText, row.turnsText].filter(Boolean).join(" · ");
    item.append(top, meta);
    // 失败原因只在 failed 时出现（model.js 已把其它状态的原因滤成空串）
    if (row.failure) {
      const failure = document.createElement("div");
      failure.className = "agent-row-failure";
      failure.textContent = `失败：${row.failure}`;
      item.append(failure);
    }
    list.append(item);
  }
}

/** 点徽标 = 展开/收起面板；每次打开现取（复用 openMenuAt(anchor) 定位，小屏自动 clamp 在视口内）。 */
async function toggleAgentPanel(anchor) {
  const panel = $("agent-panel");
  if (anchoredMenu.anchor === anchor && !panel.hidden) {
    closeAnchoredMenu();
    return;
  }
  if (!state.sessionId) return;
  const id = state.sessionId;
  $("agent-panel-count").textContent = "";
  $("agent-panel-list").textContent = "读取中…";
  openMenuAt(panel, anchor);
  try {
    const data = await api(
      `/v1/subagents?session=${encodeURIComponent(id)}&agents=1&limit=${SUBAGENT_PANEL_LIMIT}`,
    );
    // 请求途中菜单可能被关掉/改挂/切了会话：只在还挂在同一锚点上时落内容
    if (anchoredMenu.el === panel && anchoredMenu.anchor === anchor && state.sessionId === id) {
      renderAgentPanel(data);
      // 落点是在「读取中…」的尺寸上算的：内容真填进来后重量一次，避免长清单溢出视口
      openMenuAt(panel, anchor);
    }
  } catch (err) {
    if (anchoredMenu.el === panel) $("agent-panel-list").textContent = `读取失败：${err.message}`;
  }
}

function openSettings() {
  renderSettings();
  refreshLiveSettings({ force: true });
  $("settings").hidden = false;
}

function closeSettings() {
  $("settings").hidden = true;
}

function setSidebarCollapsed(collapsed) {
  if (collapsed === state.sidebarCollapsed) return;
  const anchor = state.pinned ? null : captureScrollAnchor();
  state.sidebarCollapsed = collapsed;
  store(STORE_KEYS.sidebarCollapsed, collapsed ? "1" : "0");
  applySidebarCollapsed();
  restoreScrollAnchor(anchor);
}

/** 顶栏 ☰ / 侧栏收起按钮：宽屏切折叠态，窄屏还是原来的抽屉开关。 */
function toggleSidebar() {
  if (isWideScreen()) setSidebarCollapsed(!state.sidebarCollapsed);
  else if ($("drawer").hidden) openDrawer();
  else closeDrawer();
}

function openDrawer() {
  if (isWideScreen() && state.sidebarCollapsed) setSidebarCollapsed(false);
  showDrawer();
  loadSessions().catch(() => {});
}

function closeDrawer() {
  $("drawer").hidden = true;
  $("scrim").hidden = true;
  // 宽屏抽屉常驻（CSS 强制 display），只有窄屏才是「真的关了」
  if (!isWideScreen()) $("btn-drawer")?.setAttribute("aria-expanded", "false");
}

/**
 * 抽屉底部「新建会话」表单默认收起（常驻展开会把历史列表挤掉一大截）。
 * @param {boolean} open
 * @param {string} [cwd] 预填的工作区（顶栏 ＋ 用当前会话 cwd，仓库分组 ＋ 用该组 cwd）
 */
function setNewSessionOpen(open, cwd) {
  const form = $("new-session");
  const toggle = $("btn-new-session-toggle");
  form.hidden = !open;
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (!open) return;
  if (cwd) $("new-cwd").value = cwd;
  else if (!$("new-cwd").value) $("new-cwd").value = store(STORE_KEYS.cwd) ?? state.session?.cwd ?? "";
  $("new-cwd").focus();
}

/**
 * 只把「指定工作区」表单露出来（窄屏先拉抽屉，宽屏折叠态先展开侧栏），不动草稿。
 * 失败回退走这里：当前会话还在眼前，输入框必须继续是这条会话的草稿。
 */
function showNewSessionForm(cwd) {
  if (isWideScreen()) {
    if (state.sidebarCollapsed) setSidebarCollapsed(false);
  } else showDrawer();
  loadSessions().catch(() => {});
  setNewSessionOpen(true, cwd);
}

/** 新会话表单（开一个新窗口）：露出表单 + 把草稿切到 `n:<cwd>` 这份副本。 */
function openNewSession(cwd) {
  showNewSessionForm(cwd);
  // 新会话窗口有自己的草稿副本（F7）：按表单里实际生效的 cwd 取键（`n:<cwd>`，空 cwd 也有一份）
  switchDraft(draftKeyOf(null, $("new-cwd").value.trim()));
}

/** 新建会话请求在飞（防连点建出两个会话）：表单提交与 ＋ 直达共用这一个开关。 */
let creatingSession = false;

/**
 * 新建会话的唯一实现（顶部/分组 ＋ 直达 与 抽屉表单提交 共用一份）。
 * 先校验目录再 POST，避免把「不存在/不是目录」的路径送进 registry。
 * 守卫放这里而不是各入口：组头＋ 在飞时表单里回车也不能再发一次 POST。
 */
async function createSessionIn(cwd, model = "") {
  if (creatingSession) throw new Error("上一个新建请求还在进行，请稍候");
  creatingSession = true;
  try {
    const check = await api(`/v1/workspace?path=${encodeURIComponent(cwd)}`);
    if (!check.exists || !check.isDir) throw new Error(`${cwd} 不是目录`);
    const body = { cwd: check.path };
    if (model) body.model = model;
    const data = await api("/v1/sessions", { method: "POST", body });
    store(STORE_KEYS.cwd, check.path);
    return data.session;
  } finally {
    creatingSession = false;
  }
}

/**
 * 顶部 / 分组 ＋ 的入口（用户反馈的本轮主线）：目标工作区**已知**就直接建会话，
 * 不再弹抽屉底部那张「再选一次工作区路径」的表单（早期遗留）。
 * 只有不知道 cwd（还没开会话的空白页）或建会话失败时，才退回表单让人改路径 / 看错误。
 */
async function newSessionIn(cwd) {
  const target = typeof cwd === "string" ? cwd.trim() : "";
  if (!target) {
    openNewSession(null);
    return;
  }
  if (creatingSession) return;
  $("new-error").hidden = true;
  try {
    const session = await createSessionIn(target);
    setNewSessionOpen(false);
    await openSession(session.id);
  } catch (err) {
    // 失败回退不切草稿（showNewSessionForm）：用户还在原会话里，打了一半的字不能换键
    showNewSessionForm(target);
    const error = $("new-error");
    error.textContent = `新建失败：${err.message}`;
    error.hidden = false;
  }
}

function showLogin(message) {
  $("boot")?.remove();
  $("app").hidden = true;
  // 更新横幅现在是 `<body>` 直接子节点（不再继承 `#app` 的 hidden）：退出登录时得自己收起来，
  // 否则登录页上方会挂着一条「有新版本」提示
  $("update-banner").hidden = true;
  $("login").hidden = false;
  if (message) {
    $("login-error").textContent = message;
    $("login-error").hidden = false;
  }
  $("login-token").focus();
}

function showApp() {
  $("boot")?.remove();
  $("login").hidden = true;
  $("app").hidden = false;
  // 折叠态跨刷新保持：先回放上次的选择，再让 CSS 根据 body class 收缩布局。
  state.sidebarCollapsed = store(STORE_KEYS.sidebarCollapsed) === "1";
  applySidebarCollapsed();
}

async function start() {
  // 首屏三路并发：以前是 csrf → models → sessions 串行，实测 models 与 sessions 各 ~450 ms，
  // 串起来就是 1 s 多的「空态反复重排」，低端机/公网隧道路径下非常明显。
  showApp();
  markAuthed(true);
  await Promise.all([loadCsrf(), loadModels(), loadSessions()]);
  loadCommands().catch(() => {});
  // 两件「新手友好」的事与主流程解耦：失败不挡聊天
  maybeShowFirstRun();
  checkUpdateNotice();
  const remembered = store(STORE_KEYS.session);
  if (remembered && state.sessions.some((s) => s.id === remembered)) {
    await openSession(remembered);
  } else {
    renderMessages();
    // 会话列表已经在 loadSessions 里渲染过了，这里只负责「让抽屉可见」，
    // 不要再 loadSessions 一次（那会整块重建抽屉 = 第二次闪烁）。
    showDrawer();
  }
}

/** 记住「上次是已登录」：首帧据此直接给 App 骨架，不用先闪一下登录页。 */
function markAuthed(on) {
  try {
    if (on) sessionStorage.setItem(AUTHED_KEY, "1");
    else sessionStorage.removeItem(AUTHED_KEY);
  } catch {
    // 隐私模式下 sessionStorage 不可写：退化成每次先闪登录页，不是错误
  }
}

function wasAuthed() {
  try {
    return sessionStorage.getItem(AUTHED_KEY) === "1";
  } catch {
    return false;
  }
}

/** 一次性码形如 XXXX-XXXX（Crockford base32），也接受不带连字符。 */
function isOneTimeCode(value) {
  return /^[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}$/i.test(value.replace(/\s+/g, ""));
}

async function redeemCode(code) {
  const body = { code: code.replace(/\s+/g, "") };
  const totp = $("login-totp")?.value.trim();
  if (totp) body.totp = totp;
  await api("/v1/web/otp/redeem", { method: "POST", body });
}

async function login(event) {
  event.preventDefault();
  const token = $("login-token").value.trim();
  if (!token) return;
  const button = $("login-submit");
  button.disabled = true;
  try {
    if (isOneTimeCode(token)) {
      await redeemCode(token);
    } else {
      const body = { token };
      const totp = $("login-totp")?.value.trim();
      if (totp) body.totp = totp;
      await api("/v1/web/login", { method: "POST", body });
    }
    $("login-token").value = "";
    $("login-totp") && ($("login-totp").value = "");
    $("login-totp-wrap") && ($("login-totp-wrap").hidden = true);
    $("login-error").hidden = true;
    await start();
  } catch (err) {
    if (err.status === 429) showLogin("尝试太频繁，等一分钟再试");
    else if (err.code === "bad_totp") {
      $("login-totp-wrap").hidden = false;
      $("login-totp").focus();
      showLogin("需要验证器 6 位码（TOTP）");
      return;
    } else if (err.status === 410) showLogin("一次性码已过期或已用过，请在主机上重新生成");
    else if (err.status === 401) showLogin("令牌错误");
    else showLogin(`登录失败：${err.message}`);
  } finally {
    button.disabled = false;
  }
}

/**
 * 删除当前会话（H2：网页补齐安卓已有的删除能力）。`?delete=1` 连会话文件一起删；
 * 被其它活进程持锁时服务端回 409 session_locked —— 这时不删文件，提示用户先关掉那个进程。
 * 删除后回到空态；列表里还有会话就打开最新一条，避免停在一个已不存在的会话上。
 */
/**
 * 删除会话（H2）：`?delete=1` 连会话文件一起删；被其它活进程持锁时服务端回 409 session_locked ——
 * 这时不删文件，提示用户先关掉那个进程（这条路径对非当前会话同样透出）。
 * @param {string} [target] 目标会话 id，缺省 = 当前会话（顶栏 ⋯ 行为不变）。
 * 删非当前会话：只刷新列表，当前会话视图（消息/流/统计）完全不动。
 * 删当前会话：回到空态，列表里还有会话就打开最新一条。
 */
async function deleteSession(target = state.sessionId) {
  if (!target) return;
  const id = target;
  const label = state.sessions.find((s) => s.id === id)?.name || (id === state.sessionId ? state.session?.name : null) || id.slice(0, 8);
  if (!window.confirm(`删除会话「${label}」？会话文件会一并删除，不可恢复。`)) return;
  try {
    await api(`/v1/sessions/${encodeURIComponent(id)}?delete=1`, { method: "DELETE", body: {} });
    toast("会话已删除");
  } catch (err) {
    if (err.code === "session_locked") showError("会话被其它进程占用，先关闭它再删除");
    else showError(`删除失败：${err.message}`);
    return;
  }
  if (id !== state.sessionId) {
    // 删的不是当前会话：只重拉列表（顺带刷新 /v1/workspaces 计数），不动当前视图
    await loadSessions().catch(() => {});
    renderDrawer();
    return;
  }
  await resetSessionView();
}

/** 当前会话已不存在（被删）时的视图复位：关流、清消息区，回到最新一条会话或空态。 */
async function resetSessionView() {
  state.stream?.close();
  state.stream = null;
  stopFrameWatchdog();
  stopLease();
  state.sessionId = null;
  state.session = null;
  state.items = [];
  state.byKey.clear();
  state.cardByCallId.clear();
  state.lastSeq = 0;
  state.awaitLive = true;
  state.streaming = false;
  state.stats = null;
  state.usage = null;
  store(STORE_KEYS.session, "");
  $("messages").textContent = "";
  $("session-title").textContent = "pi hub";
  $("session-title").title = "";
  setSubText("");
  renderSessionCrumbs();
  setStreamingUi(false);
  await loadSessions().catch(() => {});
  const next = state.sessions[0];
  if (next) await openSession(next.id).catch(() => {});
  else renderDrawer();
}

/**
 * 重命名指定会话（缺省 = 当前会话）。非当前会话只刷新抽屉，不动顶栏标题。
 * 服务端 `POST /v1/sessions/:id/name` 走 `requireLive()`：非 live 会话会 spawn 一个 pi 子进程（秒级 + 占锁）。
 */
async function renameSession(id = state.sessionId) {
  if (!id) return;
  const row = state.sessions.find((s) => s.id === id) ?? (id === state.sessionId ? state.session : null);
  const name = window.prompt("会话名称", row?.name ?? "");
  if (!name) return;
  try {
    await api(`/v1/sessions/${encodeURIComponent(id)}/name`, { method: "POST", body: { name } });
    if (id === state.sessionId) {
      $("session-title").textContent = name;
      if (state.session) state.session.name = name;
    }
    await loadSessions().catch(() => {});
  } catch (err) {
    showError(`重命名失败：${err.message}`);
  }
}

/**
 * 压缩指定会话上下文（缺省 = 当前会话）。服务端 `POST /v1/sessions/:id/compact` 走 `requireLive()`：
 * 对非当前会话操作会 spawn 一个 pi 子进程（秒级 + 占锁）。
 */
async function compactSession(id = state.sessionId) {
  if (!id) return;
  try {
    await api(`/v1/sessions/${encodeURIComponent(id)}/compact`, { method: "POST", body: {} });
    toast("已请求压缩");
  } catch (err) {
    showError(`压缩失败：${err.message}`);
  }
}

async function logout() {
  try {
    await api("/v1/web/logout", { method: "POST", body: {} });
  } catch {
    // 即使 csrf 过期也要清本地状态
  }
  state.stream?.close();
  state.stream = null;
  state.sessionId = null;
  state.csrf = null;
  store(STORE_KEYS.session, "");
  $("session-actions").hidden = true;
  $("live-slot").hidden = true;
  clearAgentBadge();
  showLogin();
}

async function checkUpdate() {
  try {
    const data = await api("/v1/update");
    if (data?.error) {
      toast(`检查失败：${data.error}`);
      return;
    }
    const parts = [`服务端 ${data.server.current} → ${data.server.latest ?? "?"}`];
    if (data.android?.current) parts.push(`安卓 ${data.android.current} → ${data.android.latest ?? "?"}`);
    toast(parts.join(" · "));
  } catch (err) {
    toast(`检查失败：${err.message}`);
  }
}

// ---------- 事件绑定 ----------

function wire() {
  $("login-form").addEventListener("submit", login);
  $("btn-drawer").addEventListener("click", toggleSidebar);
  $("btn-new").addEventListener("click", () => newSessionIn(state.session?.cwd ?? null));
  // 折叠态图标栏（56px）：与侧栏内同名入口等价，没入口就不存在
  $("btn-rail-new").addEventListener("click", () => newSessionIn(state.session?.cwd ?? null));
  $("btn-refresh").addEventListener("click", () => refreshSessionList());
  // 图标栏 ⋯ 与顶栏 ⋯ 走同一个定位器：菜单从被点的按钮旁长出（R8-F1）
  $("btn-rail-more").addEventListener("click", () => toggleMenuAt($("btn-rail-more")));
  bindMsgContextMenu();
  bindAnchoredMenu();
  // 组头 ⋮ 菜单（与顶栏 ⋯ 同一个 openMenuAt 定位器）
  $("btn-group-toggle").addEventListener("click", toggleGroupCollapsed);
  $("btn-group-delete").addEventListener("click", () => deleteWorkspace());
  $("error-banner-close").addEventListener("click", hideError);
  // 跨断点拖窗：顶栏入口/☰ 的 aria 语义都跟着宽度变（applySidebarCollapsed 内部会转调 applyTopbarChrome）
  window.addEventListener("resize", applySidebarCollapsed);
  $("btn-new-session-toggle").addEventListener("click", () => setNewSessionOpen($("new-session").hidden));
  // 会话列表「加载更早」：before=已载入最后一行 updatedAt
  $("btn-load-older").addEventListener("click", () => loadSessions({ older: true }).catch((err) => toast(`加载失败：${err.message}`)));
  $("scrim").addEventListener("click", closeDrawer);
  // 键盘：Esc 关「更多」菜单 / 窄屏抽屉；Ctrl(⌘)+K 直接跳到会话搜索
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (closeAnchoredMenu()) return;
      // 宽屏下抽屉是常驻侧栏，不接受 Esc 关闭
      if (!isWideScreen() && !$("drawer").hidden) closeDrawer();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openDrawer();
      const search = $("session-search");
      search.focus();
      search.select();
      return;
    }
    // Ctrl/⌘+B：折叠/展开侧栏（与参考端 DSH 的 sidebar.left.toggle 同一个键位习惯）
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "b") {
      event.preventDefault();
      toggleSidebar();
    }
  });
  $("session-search").addEventListener("input", (event) => {
    state.search = event.target.value;
    renderDrawer();
  });
  $("new-session").addEventListener("submit", async (event) => {
    event.preventDefault();
    const cwd = $("new-cwd").value.trim();
    const model = $("new-model").value;
    const error = $("new-error");
    error.hidden = true;
    try {
      const session = await createSessionIn(cwd, model);
      setNewSessionOpen(false);
      await openSession(session.id);
    } catch (err) {
      error.textContent = `新建失败：${err.message}`;
      error.hidden = false;
    }
  });
  $("prompt").addEventListener("input", () => {
    autosize();
    updateSlash();
    // 边打边存：切会话/刷新都不丢（F7）；隐私模式下 saveDraft 静默失败
    saveDraft(state.draftKey, $("prompt").value);
  });
  $("prompt").addEventListener("blur", hideSlash);
  $("prompt").addEventListener("keydown", (event) => {
    // 命令补全浮层打开时优先吞掉导航键（不能把 Enter 当发送）
    if (state.slash.open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        moveSlash(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        applySlash();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        hideSlash();
        return;
      }
    }
    if (event.key === "Escape" && state.slash.open) hideSlash();
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });
  $("btn-send").addEventListener("click", send);
  $("btn-stop").addEventListener("click", stop);
  $("btn-send-mode").addEventListener("click", toggleSendMode);
  renderSendMode();
  $("image-input").addEventListener("change", async (event) => {
    await addImages([...event.target.files]);
    event.target.value = "";
  });
  $("doc-input").addEventListener("change", async (event) => {
    for (const file of event.target.files) await addDoc(file);
    event.target.value = "";
  });
  $("model-select").addEventListener("change", async (event) => {
    const [provider, ...rest] = event.target.value.split("/");
    const modelId = rest.join("/");
    if (!provider || !modelId || !state.sessionId) return;
    try {
      await api(`/v1/sessions/${state.sessionId}/model`, { method: "POST", body: { provider, modelId } });
      setSubText([state.session?.cwd, `${provider}/${modelId}`].filter(Boolean).join(" · "));
    } catch (err) {
      toast(`切换模型失败：${err.message}`);
    }
  });
  $("thinking-select").addEventListener("change", async (event) => {
    if (!state.sessionId) return;
    try {
      await api(`/v1/sessions/${state.sessionId}/thinking`, { method: "POST", body: { level: event.target.value } });
    } catch (err) {
      toast(`切换强度失败：${err.message}`);
    }
  });
  $("messages").addEventListener("scroll", () => {
    const box = $("messages");
    // 贴底判定走 compose.isPinned（阈值 32，可 node 单测）。
    // F8 修复（W-VERIFY）：流式 append 会让 scrollHeight 变长而 scrollTop 不动，
    // 此刻 gap>32 不等于「用户上滑」——只有 scrollTop 真的变小才失跟，否则保持原状态。
    const top = box.scrollTop;
    const prev = state.lastScrollTop;
    if (isPinned(box)) state.pinned = true;
    else if (top < prev - 2) state.pinned = false;
    state.lastScrollTop = top;
    $("btn-jump").hidden = state.pinned;
    // 窗口块只跟着 scroll 更新（合帧，不重建 DOM）
    scheduleProgress();
    // 上翻到阈值内就自动 prepend 一页更早历史（按钮仍保留；到底后 historyHasMore=false 自己停）
    if (top < OLDER_SCROLL_THRESHOLD_PX && state.historyHasMore && !state.historyLoadingOlder) {
      loadOlderHistory().catch(() => {});
    }
  });
  $("btn-jump").addEventListener("click", scrollToBottom);
  bindScrollProgress();
  $("messages").addEventListener("click", async (event) => {
    const copy = event.target.closest("[data-copy]");
    if (!copy) return;
    const code = copy.closest(".code-card")?.querySelector("code");
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code.textContent ?? "");
      copy.textContent = "已复制";
      setTimeout(() => {
        copy.textContent = "复制";
      }, 1500);
    } catch {
      toast("复制失败（浏览器不允许）");
    }
  });
  // toggle 不冒泡，但捕获阶段仍会经过祖先：记下用户手动开关过思考块 / 工具卡。
  // `dataset.auto` 是 setDetailsOpen() 打的标记（程序化改动不算用户意图）。
  $("messages").addEventListener(
    "toggle",
    (event) => {
      const block = event.target;
      const isFold = block?.classList?.contains("thinking-block") || block?.classList?.contains("tool-card");
      if (!isFold) return;
      if (block.dataset.auto === "1") {
        delete block.dataset.auto;
        return;
      }
      block.dataset.touched = "1";
    },
    true,
  );
  $("btn-menu").addEventListener("click", () => toggleMenuAt($("btn-menu")));
  // 「收起全部过程 / 展开全部过程」：一个开关，文案与状态都由 processFoldLabel(processFoldedNow()) 决定
  $("btn-process-fold").addEventListener("click", () => {
    closeAnchoredMenu();
    applyProcessFolded(!processFoldedNow());
  });
  $("btn-rename").addEventListener("click", async () => {
    closeAnchoredMenu();
    await renameSession();
  });
  $("usage-stats-close").addEventListener("click", closeUsageStats);
  $("usage-stats").addEventListener("click", (event) => {
    if (event.target === $("usage-stats")) closeUsageStats();
  });
  // 会话行 ⋮ 菜单（W3）：每一项都作用于**该行**会话；顶栏 ⋯ 仍作用于当前会话
  $("btn-session-rename").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await renameSession(id);
  });
  $("btn-session-fork").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await forkSession({ id, clone: true });
  });
  $("btn-session-export").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await exportSession(id);
  });
  $("btn-session-share").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await shareSession(id);
  });
  $("btn-session-delete").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await deleteSession(id);
  });
  $("btn-session-compact").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await compactSession(id);
  });
  $("btn-update").addEventListener("click", async () => {
    closeAnchoredMenu();
    store(STORE_KEYS.updateCheckedAt, String(Date.now()));
    await checkUpdate();
  });
  $("update-banner-close").addEventListener("click", () => {
    $("update-banner").hidden = true;
  });
  $("update-banner-more").addEventListener("click", () => {
    const full = $("update-banner-all");
    full.hidden = !full.hidden;
    $("update-banner-more").textContent = full.hidden ? "展开改了什么" : "收起";
  });
  $("first-run-close").addEventListener("click", dismissFirstRun);
  // 会话操作直达条（顶栏下方）：高频会话动作的**唯一入口**（⋯ 菜单不再重复这 6 项）
  $("act-fork").addEventListener("click", async () => {
    if (!state.sessionId) return;
    await forkSession({ clone: true });
  });
  $("act-rewind").addEventListener("click", rewindLastTurn);
  $("act-compact").addEventListener("click", async () => {
    await compactSession();
    refreshLiveSettings({ force: true });
  });
  $("act-export").addEventListener("click", async () => {
    await exportSession();
  });
  $("act-share").addEventListener("click", async () => {
    await shareSession();
  });
  $("act-usage").addEventListener("click", openUsageStats);
  // 槽位徽标 = 活跃会话清单（哪几个活着），清单底部再给「调整上限」一个低频入口
  $("live-slot").addEventListener("click", () => toggleLiveMenu($("live-slot")));
  // 子代理徽标 = 本会话子代理面板（V2）：点开现取，不做后台轮询
  $("agent-slot").addEventListener("click", () => toggleAgentPanel($("agent-slot")));
  $("btn-live-settings").addEventListener("click", () => {
    closeAnchoredMenu();
    openSettings();
  });
  $("settings-maxlive-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = Number($("settings-maxlive-input").value);
    if (!Number.isInteger(value) || value < 1 || value > 32) {
      toast("上限需为 1–32 的整数");
      return;
    }
    try {
      const view = await api("/v1/settings", { method: "POST", body: { maxLive: value } });
      liveLimitAt = Date.now();
      applyLiveLimit(view);
      toast(`已改为 ${view.effective.value}（立即生效，不用重启 hub）`);
    } catch (err) {
      toast(`保存失败：${err.message}`);
    }
  });
  $("btn-settings").addEventListener("click", () => {
    closeAnchoredMenu();
    openSettings();
  });
  $("settings-close").addEventListener("click", closeSettings);
  $("settings").addEventListener("click", (event) => {
    if (event.target === $("settings")) closeSettings();
  });
  $("btn-clear-cache").addEventListener("click", () => {
    const removed = clearHistoryCaches();
    renderSettings();
    toast(removed ? `已清理 ${removed} 个会话缓存` : "没有可清理的缓存");
  });
  $("settings-origin-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const target = normalizeOrigin($("settings-origin-input").value);
    if (!target) {
      toast("地址不合法（需 http(s)://host[:port]）");
      return;
    }
    if (target === location.origin) {
      toast("已经是当前地址");
      return;
    }
    location.href = `${target}/`;
  });
  $("btn-load-history").addEventListener("click", () => loadOlderHistory());
  $("btn-delete-session").addEventListener("click", async () => {
    closeAnchoredMenu();
    await deleteSession();
  });
  $("btn-logout").addEventListener("click", async () => {
    closeAnchoredMenu();
    await logout();
  });
}

// ---------- 自动更新提示 ----------
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * 自动检查更新（24 h 一次）：有新版才显示横幅，取数失败/旧服务端没这路由一律静默。
 * 手动入口还在菜单里（检查更新 → toast），两条路读同一个 `/v1/update`（服务端 1 h 缓存）。
 */
/** 一组纯文本条目填进 <ul>（服务端/`CHANGELOG.md` 的内容一律走 textContent，不拼 HTML）。 */
function fillNotes(list, items) {
  list.textContent = "";
  for (const text of items ?? []) {
    const li = document.createElement("li");
    li.textContent = text;
    list.append(li);
  }
  list.hidden = (items?.length ?? 0) === 0;
}

async function checkUpdateNotice() {
  try {
    if (!shouldAutoCheckUpdate(store(STORE_KEYS.updateCheckedAt), Date.now(), UPDATE_CHECK_INTERVAL_MS)) return;
    // 先落时间戳：离线/代理坏时不该每次刷新都再试一遍（失败也没有可操作的信息）。
    store(STORE_KEYS.updateCheckedAt, String(Date.now()));
    const data = await api("/v1/update");
    const view = updateBannerView(data);
    if (!view) return;
    $("update-banner-text").textContent = view.text;
    if (data?.server?.url) $("update-banner-link").href = data.server.url;
    // 前 3 条 + 「展开改了什么」：条目全部来自 API 的 server.newer（不在这里写死 changelog）。
    fillNotes($("update-banner-notes"), view.items);
    fillNotes($("update-banner-all"), view.all);
    $("update-banner-all").hidden = true;
    $("update-banner-more").hidden = view.all.length <= view.items.length;
    $("update-banner-more").textContent = view.moreLabel;
    $("update-banner").hidden = false;
  } catch {
    // 离线、内网、旧服务端（404）：不打扰
  }
}

// ---------- 首次运行向导（新手友好） ----------

/**
 * 还没配对过任何设备时弹一次「从易到难怎么连」。地址全部来自 `/v1/reach`（服务端实测），
 * 不在前端猜 127.0.0.1 / 192.168.x.x —— 那正是新手填错的第一来源。
 */
async function maybeShowFirstRun() {
  if (store(STORE_KEYS.firstRunSeen) === "1") return;
  try {
    const reach = await api("/v1/reach");
    if (!reach?.firstRun) {
      // 已经配对过：不弹，也不再来问（服务端判定「firstRun」只对全新部署为真）
      store(STORE_KEYS.firstRunSeen, "1");
      return;
    }
    const guide = firstRunGuide(reach);
    $("first-run-title").textContent = guide.title;
    const list = $("first-run-lines");
    list.textContent = "";
    for (const line of guide.lines) {
      const li = document.createElement("li");
      // 文案里的 `code` 用反引号标出：切段插入，别 innerHTML（服务端地址来自网络）。
      const parts = String(line).split("`");
      parts.forEach((part, i) => {
        if (!part) return;
        if (i % 2 === 1) {
          const code = document.createElement("code");
          code.textContent = part;
          li.append(code);
        } else {
          li.append(document.createTextNode(part));
        }
      });
      list.append(li);
    }
    $("first-run-tutorial").href = guide.tutorialUrl;
    $("first-run").hidden = false;
  } catch {
    // 旧服务端没有 /v1/reach：安静降级到「看教程」（登录页本来就有链接）
  }
}

function dismissFirstRun() {
  $("first-run").hidden = true;
  store(STORE_KEYS.firstRunSeen, "1");
}

// ---------- 启动 ----------

async function boot() {
  // 设置面（X4）先落主题/字号再画首屏，避免先闪默认样式。
  applyTheme();
  applyFontScale();
  // 抽屉分组折叠态跨刷新保持（F3）：坏数据由 parseCollapsedGroups 吃掉
  state.collapsedGroups = parseCollapsedGroups(store(STORE_KEYS.collapsedGroups));
  // 已读时间戳（未读蓝点）也从 localStorage 回放：坏值当空表
  state.readAt = loadReadAt();
  // 「收起全部过程」开关也回放：坏数据由 parseProcessFolded 吃掉
  state.processFolded = parseProcessFolded(store(STORE_KEYS.processFolded));
  // 执行中发送方式（r11 契约 B）：默认插队，用户切换过就跨刷新保持（坏值归一成 steer）
  state.streamingSendMode = normalizeStreamingSendMode(store(STORE_KEYS.streamingSendMode));
  // 切回前台算「看到了」：后台期间攒下的更新在回来那一刻清掉未读
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") noteCurrentRead();
  });
  wire();
  autosize();
  // 首屏草稿（F7）：还没开会话时用「上次工作区」的新会话键；记住的会话在 openSession 里换副本
  switchDraft(draftKeyOf(null, store(STORE_KEYS.cwd) ?? ""));
  // 首帧定屏：两屏在 HTML 里都带 hidden，若等 /v1/web/session 往返结束才显示，
  // 首次访问会先看到一片纯背景色（这就是「第一次进来闪一下」）。
  // 这里同步按上次登录态先画一屏骨架，拿到真实结果再纠正。
  if (wasAuthed()) showApp();
  else showLogin();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  let session = null;
  try {
    session = await fetch("/v1/web/session", { credentials: "same-origin" }).then((r) => r.json());
  } catch {
    session = null;
  }
  if (session?.ok) {
    await start();
    return;
  }
  markAuthed(false);
  // `pi-hub web` 打印的链接带 #code=XXXX-XXXX：直接兑换成 cookie，不要求手输。
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const code = hash.get("code");
  if (code) {
    history.replaceState(null, "", location.pathname + location.search);
    try {
      await redeemCode(code);
      await start();
      return;
    } catch (err) {
      showLogin(err.status === 410 ? "一次性码已过期或已用过，请在主机上重新生成" : `一次性码登录失败：${err.message}`);
      return;
    }
  }
  showLogin();
}

boot();
