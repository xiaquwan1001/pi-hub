// pi hub 网页端的底座：跨模块共享的常量 / 可变状态 / localStorage 封装。
// 这一层不 import 兄弟业务模块（其余模块都 import 它，反过来会成环）；
// 例外叶子：只读生成物常量 `protocol.generated.js`/`protocol-path.js`、只依赖两张纯数据键表的 `i18n.js`、
// 纯函数叶子 `echo.js` 与 L3 视口适配 `platform-viewport.js`（断点/形态判断的唯一出口）。

import { endpointPath } from "./protocol-path.js";
import { SHARED } from "./protocol.generated.js";
import { t } from "./i18n.js";
import { AUTO_LOAD_TOP_PX, HISTORY_CACHE_PREFIX } from "./model-view.js";
import { queuedEchoIndex } from "./echo.js";
// B-4（platform-intent-r1）：队列帧/行/附件尾注/取回计划是纯函数，已抽到模型层叶子 model-queue.js；
// 这里 import 供本模块调用，并 re-export 兼容既有调用方与单测。queue-reorder-r1 Stage 2 的改序/切 kind/
// 来源徽标/快照合并同样落在 model-queue.js（纯函数），本层只做 DOM 接线与乐观/回滚。
import {
  applyQueueSnapshot,
  dequeuePlan,
  movePlan,
  queueCount,
  queueItemsOf,
  queueMoveRequestBody,
  queueSupportsReorder,
  queueWithRows,
  removedQueueTexts,
  sourceBadgeOf,
  toggleKindPlan,
} from "./model-queue.js";
export { dequeuePlan, normalizeQueueFrame, queueCount, queueRows, stripQueuedAttachments } from "./model-queue.js";

export const $ = (id) => document.getElementById(id);

/**
 * 桌面断点/形态判断（宽屏 vs 窄屏抽屉）已收进 L3 `platform-viewport.js`（`layoutMode()`/`isWideScreen()`）：
 * 断点与 style.css 的 `@media (min-width: 900px)` 一致；这里 re-export 保持既有调用方兼容。
 */
export { isWideScreen, layoutMode } from "./platform-viewport.js";

/**
 * 桌面折叠态=图标栏宽度（对齐 DSH 的 `SIDEBAR_COLLAPSED=56`）。
 * 必须与 style.css 里的 `--sidebar-rail` 一致；主区靠 `left: var(--sidebar)` 自动跟着重排。
 */
const SIDEBAR_RAIL = 56;
export const STORE_KEYS = {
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
  /** 语言档位（i18n-r1 X15）：follow / zh-CN / en，坏值归一成 follow（见 model-view.js#normalizeLocaleMode）。 */
  locale: "pihub.locale",
  /** 会话已读时间戳（id → epoch ms，JSON）：抽屉「完成未读」蓝点用（对齐安卓 readAt）。 */
  readAt: "pihub.readAt",
  /** 已「收起全部过程」的会话（id → 1，JSON）：顶栏 ⋯ 那一条的开关状态（见 model.js#parseProcessFolded）。 */
  processFolded: "pihub.processFolded",
  /** 执行中发送方式（r11-boot-steer 契约 B 指定的键名，不是 `pihub.*`）：`steer` 插队 / `followUp` 排队。 */
  streamingSendMode: "pi-hub.streamingSendMode",
  /** 抽屉工作区排序档（ui-r18 T3，X7）：`recent` / `interaction` / `size`，坏值回落 interaction。 */
  workspaceSort: "pihub.workspaceSort",
  /** 客户端最近交互工作区（交互档 LRU，JSON 数组）：对齐安卓 prefs `recentCwds`，升级/刷新不重置。 */
  recentWorkspaces: "pihub.recentWorkspaces",
  /** 上一次抽屉渲染的工作区组序（JSON 数组）：交互档「上一版相对位置」兜底，跨刷新保持。 */
  workspaceOrder: "pihub.workspaceOrder",
  /** 固定会话（dispatch-r14 W-PIN）：有序 id 列表，JSON 数组；对齐安卓 prefs pinnedSessions。 */
  pinnedSessions: "pihub.pinnedSessions",
  /** 固定工作区（dispatch-r14 W-PIN）：有序归一化 cwd 列表，JSON 数组；对齐安卓 prefs pinnedWorkspaces。 */
  pinnedWorkspaces: "pihub.pinnedWorkspaces",
  /** 工作区自定义分组（workspace-groups-r1）：本地偏好 JSON；对齐安卓 prefs workspaceGroups。 */
  workspaceGroups: "pihub.workspaceGroups",
  /** 当前选中的分组 tab（F5 后保持；新建分组会自动切到该组，刷新回落由显式刷新重置）。 */
  activeWorkspaceGroupTab: "pihub.activeWorkspaceGroupTab",
  /** 是否在抽屉隐藏未分组工作区（本地偏好 "1"/"0"）。 */
  hideUngroupedWorkspaces: "pihub.hideUngroupedWorkspaces",
  /** 排队改序/切 kind 的丢失面警告已确认「不再提示」（queue-reorder-r1 Stage 2）。 */
  queueReorderWarned: "pihub.queueReorderWarned",
  /** 主机证书指纹（T7/L3-2，shell-tls-pin.js）：host → pin 列表 JSON；启动时推给薄壳 `setTlsPins`（无桥忽略）。 */
  tlsPins: "pihub.tlsPins",
};

/** sessionStorage：上次是否已登录（只为决定首帧画哪屏）。 */
export const AUTHED_KEY = "pihub.authed";

export const COMMAND_TTL_MS = 5 * 60 * 1000;
export const IMAGE_MAX_EDGE = SHARED.image.maxEdge;
export const IMAGE_QUALITY = SHARED.image.quality / 100;

// 跨端统一值（单一真源 docs/archive/cross-platform/INTERACTION-SPEC.md X2/X3；与安卓同值）：
//   断线续租 30s、流式增量渲染节流 80ms。SSE 判死 75s / 探活 15s 与重连退避在
//   `web/stream.js`（连接层单测钉住），这里不再抄一份。
export const LEASE_INTERVAL_MS = 30_000;

export const DELTA_FLUSH_MS = 80;

// X1 长按阈值（与安卓 Compose `combinedClickable` 默认 400ms 同值；INTERACTION-SPEC X1）。
export const LONG_PRESS_MS = 400;

// 历史分页（X5）：首屏/每页的原始消息条数、本地缓存上限与保留期。
export const HISTORY_PAGE_SIZE = 60;

// 上翻自动加载阈值（px）：单一真源在 model-view.js#AUTO_LOAD_TOP_PX（此处仅为兼容旧引用转出）。
export const OLDER_SCROLL_THRESHOLD_PX = AUTO_LOAD_TOP_PX;
export const HISTORY_CACHE_MAX = 300;

export const HISTORY_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const state = {
  csrf: null,
  /** 会话已读时间戳（id → ms）。只存本机 localStorage：跨设备不一致可接受（服务端没有已读口径）。 */
  readAt: {},
  /** 已「收起全部过程」的会话（id → 1）：思考块 / 工具卡一律收起，流式新块也不重开。 */
  processFolded: {},
  sessions: [],
  /** 服务端全量会话数（`/v1/sessions.total`）；`sessionTruncated` 见下。 */
  sessionTotal: 0,
  /**
   * 已载入窗口之外还有会话（`/v1/sessions.truncated`；D4：读进 hasMore 判据，见 model-view.js#hasOlderSessions）。
   * 已与 total 交叉闸门（非翻页刷新只有 `hasOlderSessions(total, loaded)` 成立时才保留），不等于服务端原始 `truncated` 字段。
   */
  sessionTruncated: false,
  /** 正在翻页（全局旧路径防连点；组内翻页用 `groupPages[cwd].loading`）。 */
  sessionsLoadingOlder: false,
  /**
   * 组内会话分页三态（dispatch-r11 W2）：归一化 cwd → `{cursor, total, truncated, loading}`；
   * 读写口径只在 `model-view.js#groupPageOf/setGroupPage`，`drawer.js` 按它画组尾
   * 「加载更早会话（x/y）」/「加载中…」。
   */
  groupPages: {},
  /**
   * 本次页面已点 × 关闭一级「加载更早工作区」提示行（dispatch-r9 R1 + dispatch-r11 D3）：
   * 只是内存态，不取消数据、也不阻止后续加载。显隐由 `model-view.js#olderBannerVisible` 算；
   * 清回 false 的时机只有**用户显式刷新**（`refreshSessionList`）与**搜索词变化**，
   * `loadSessions` 的自动刷新分支一律不清（D3）。
   */
  olderBannerDismissed: false,
  /**
   * 回放水位（epoch ms，服务端时钟 = 历史消息 `ts` 的最大值）（dispatch-r12 U6）：
   * `consumeReplayFrames` 丢弃「早于水位且未匹配历史」的回放帧（属于被 `/tree` 回滚掉的旧分支）。
   * 0 = 不知道（不做过滤）；`openSession` 按新历史重算，回滚刷新取「新历史 ∪ 被丢弃的旧视图」的较大者。
   */
  replayFloorMs: 0,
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
  /**
   * 无当前会话（新会话草稿 / 刚打开页面）时选的模型：`#model-select` 的 change 先记这里，
   * 首次发送 `POST /v1/sessions` 时作为 `body.model` 带上，成功后清空（对齐安卓 r13 C3）。
   */
  pendingModel: "",
  items: [],
  /**
   * live 条目的身份索引：`L<turnIndex>:<messageIndex>` → item。
   * 身份是一条 **message**（服务端三元组），不是「最后一条还在 streaming 的 assistant」；
   * `L` 前缀把 live 键与历史项隔开（byKey 只装 live 项，不会和历史项撞键误合并）。
   */
  byKey: new Map(),
  /** 会话级工具卡：`tool_use.id` ↔ `tool_result.toolCallId`（tool_call/tool_start/tool_end 落到同一张卡）。 */
  cardByCallId: new Map(),
  models: [],
  levels: [],
  level: null,
  /** 全局默认模型 id/别名（GET /v1/thinking 的 model；面板默认项/标题展示用）。 */
  defaultModel: null,
  /** 全局默认推理档位 + 可选档位（GET /v1/thinking）：新草稿默认项与默认档位展示的真源。 */
  defaultLevel: null,
  defaultLevels: [],
  /** 新草稿里选的推理档位（空串=跟随默认；建会话后首次发送前应用）。 */
  pendingLevel: "",
  streaming: false,
  /** 执行中发送方式（r11 契约 B）：`steer` = 立即插队（默认），`followUp` = 等这轮说完（显式切换）。 */
  streamingSendMode: "steer",
  images: [],
  docs: [],
  stats: null,
  statsRequest: 0,
  /** 用量弹层：null 为会话累计，否则只显示选中轮有计量的调用。 */
  usageDetail: null,
  /** 当前正在生成的 assistant item；turn_end 只能写入它，不能回写上一轮。 */
  activeAssistant: null,
  /** `/v1/workspaces` 的服务端汇总（组头数字与组序的单一来源；拉不到时为空数组）。 */
  workspaces: [],
  /** 已迁移 / 占位工作区（refresh-migrated-placeholders-r1）：由 `collectMigratedWorkspaces` 收口，抽屉折叠段展示。 */
  migratedWorkspaces: [],
  /** `/v1/workspaces` 的 total/truncated（dispatch-r11 W2 一级「加载更早工作区」分页判据）。 */
  workspaceTotal: 0,
  workspaceTruncated: false,
  /** 一级已放下的工作区条数上限（0 = 默认一页；`loadMoreWorkspaces` 每次 +WORKSPACE_PAGE_SIZE）。 */
  workspaceLimit: 0,
  /**
   * 抽屉工作区排序档（ui-r18 T3，X7）：`recent` 最近活跃 / `interaction` 客户端交互 / `size` 工作区体积。
   * 持久化在 localStorage（[STORE_KEYS.workspaceSort]）；坏值回落 `interaction`。
   */
  workspaceSortMode: "interaction",
  /**
   * 客户端最近交互的工作区（LRU，最近在前）：`interaction` 档的第一输入（与服务端时间戳无关）。
   * 切会话 / 在组内新建 / 点组头时 touch（`touchRecentWorkspace`）。
   */
  recentWorkspaces: [],
  /** 上一次抽屉渲染的组序（path 列表）：作为三档的「上一版相对位置」平手兜底（新组不插队）。 */
  workspaceOrder: [],
  /** 最近活跃（recent）提交式排序状态：只有绿色正式汇报出现/更新才改顺序（见 model-status.js#commitRecentActivity）。 */
  recentActivity: { order: [], ranks: {}, workspaceOrder: [], workspaceRanks: {}, seenReports: {}, initialized: false },
  /**
   * 固定会话 / 固定工作区（dispatch-r14 W-PIN，本地 prefs 语义）：有序列表，抽屉按它稳定置顶。
   * 启动时由 sessions.js#loadPinnedPrefs 从 localStorage 的 [STORE_KEYS.pinnedSessions] /
   * [STORE_KEYS.pinnedWorkspaces] 读入；坏值由 pins.js#parsePinned 吃掉（回空表不崩）。
   */
  pinnedSessions: [],
  pinnedWorkspaces: [],
  /**
   * 工作区自定义分组（workspace-groups-r1）：`[{id,name,paths}]`；启动时由 sessions.js#loadWorkspaceGroupPrefs
   * 从 [STORE_KEYS.workspaceGroups] 读入，坏值由 workspace-groups.js#parseWorkspaceGroups 归一化回空表。
   */
  workspaceGroups: [],
  /** 当前抽屉选中的分组 tab（本地偏好持久化：F5 保持，显式刷新复位到 `__all__`）。 */
  activeWorkspaceGroupTab: "__all__",
  /** 抽屉是否隐藏未分组工作区（本地偏好；默认显示）。 */
  hideUngroupedWorkspaces: false,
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
  /**
   * 最近一次**真实**滚动帧的方向（X18，对齐 android `JumpControls.kt#JumpDirection`）：
   * `none` = 还没滚过 / 被显式跳转重置；`older` = 往上滚；`newer` = 往下滚。
   * 跳转双键显隐由 `model-view.js#jumpControlsVisibility` 按它裁决。
   */
  jumpDirection: "none",
  /** 输入框当前对应的草稿键（会话 id / `n:<cwd>`）：切会话时换副本，发送成功后清掉。 */
  draftKey: "",
  /**
   * 每个草稿键的输入缓冲**文字**（`Map<key, string>`；空文本 = 无条目），与 `attachmentsByKey` 同一把键。
   * 它是切会话时文字的唯一真源；`localStorage`（`pihub.draft.<key>`）只是它的跨刷新镜像 ——
   * 隐私模式 / 站点数据被禁 / 配额满时 `store()` 静默失败，只靠 localStorage 就会「切回来文字整段没了，
   * 而附件（内存表）还在」。
   */
  draftsByKey: new Map(),
  /**
   * 每个草稿键的输入缓冲区附件（图片 + 文件；ui-r19 R1，与安卓 `attachmentsByKey` 同口径）：
   * `Map<key, {images, docs}>`。`state.images` / `state.docs` 只是「当前键」的视图，切键时换副本。
   */
  attachmentsByKey: new Map(),
  /** 桌面侧栏折叠态（跨刷新保持）；窄屏忽略。 */
  sidebarCollapsed: false,
  /** 抽屉里已折叠的工作区 cwd 列表（跨刷新保持）。 */
  collapsedGroups: [],
  /** 当前会话的 SSE 控制器（`web/stream.js`；游标/边界/判死/退避都在它里面）。 */
  stream: null,
  /** 链路是否活着（`onState("open")` 为真）：断线期间才打 `/lease` 续租。 */
  streamUp: false,
  /** 全局事件流（`GET /v1/events`，dispatch-r13 U4/W-LIVE）的 SSE 控制器：与会话流分开，无 seq/回放。 */
  globalStream: null,
  /** 全局事件流是否活着：`live_sessions/session_live` 实时推送；不可用时由 10s 快照轮询兜底。 */
  globalStreamUp: false,
  /** E4/E7：全局流摘要基线 + 协议协商状态（最近 health / capabilities / 版本 / 不匹配提示；旧服务端保守缺省）。 */
  globalSessionsDigest: null, health: null, capabilities: [], capabilitiesKnown: false, globalStreamUnsupported: false, protocolStatus: "unknown", serverProtocolVersion: null, protocolNotice: null,
  /**
   * 当前会话是否「只读打开中」（peek-mode-r1：`detail` 说不能连 /events）。
   * 发送成功（服务端 `claimed:true`）时据此决定要不要弹「已接管」—— 已经实时/桌面 attach 时不弹。
   */
  peeking: false, attachReadOnly: false, peek: null,
  /**
   * 桌面 owner attach 且服务端快照 `session.relay.connected===true && ops` 含 `"rewind"`：
   * 回退/编辑可跳过客户端前置 abort（owner handler 自己 abort+waitIdle），直接 `/tree`。
   * 缺省 false（旧服务端/无 relay/ops 无 rewind 保持既有路径）。
   */
  attachRewind: false,
  /** 已经「发送即接管」过的会话 id：晚到的 peek 快照不许再把刚接上的流停掉（与安卓 claimedLive 同口径）。 */
  claimedFor: null,
  /** 断线期间的 /lease 续租定时器与目标会话。 */
  leaseTimer: null,
  leaseSessionId: null,
  commands: null,
  commandsAt: 0,
  slash: { open: false, items: [], active: 0, from: -1, to: -1 },
  /**
   * 当前会话的排队消息（dispatch-r11 W4）：SSE `queue` 帧的 `{steering, followUp}` 两列表原样落这里；
   * queue-reorder-r1 Stage 2 追加 `items`（带 id/来源，旧服务端帧为 null）与 `version`；
   * 读写口径只在 `applyQueueFrame` / `removeQueuedItem` / `editQueuedItem` / `moveQueuedItem` /
   * `toggleQueuedItemKind` / `dequeueAll` / `clearQueue`。
   */
  queue: { steering: [], followUp: [] },
  /**
   * 排队消息的附件登记（会话 id → `[{text, images, docs}]`）：`queue` 帧/`queue/clear` 只回文本，
   * 客户端按发送顺序记着每条排队消息的附件；撤回并编辑/单条编辑只回填文本与文档附件，
   * 图片不回填输入区（N3 分支 B：已发图片随撤回消失）。纯撤回 / 编辑成功 / 清队列 / SSE 队列帧消失时消费掉。
   */
  queuedAttachments: new Map(),
  /**
   * 正在朗读的那条消息（`speechSynthesis` 同一时刻只该有一条）：
   * 上下文菜单（dialogs）写它，本轮操作行的「朗读/停止」文案（messages）读它 —— 跨模块共享，所以放在这里。
   */
  speakingItem: null,
  /**
   * 会话多选（D11，dispatch-r14 W-MULTI）：`sessionSelection` = 抽屉处于多选态，
   * `selectedSessionIds` = 选中的会话 id，`sessionSelectionCwd` = 「全选」范围（进入多选时那一行所属工作区）。
   */
  sessionSelection: false,
  selectedSessionIds: new Set(),
  sessionSelectionCwd: "",
  /**
   * 轮次多选（D11，dispatch-r14 W-MULTI）：`turnSelection` = 会话内多选态，
   * `selectedTurnKeys` = 选中的轮 key（本轮首条消息身份，见 selection-model.js#itemIdentity），
   * `turnSelectionSessionId` = 开选时的会话 id（换会话后旧 key 失效，自动退出）。
   */
  turnSelection: false,
  selectedTurnKeys: new Set(),
  turnSelectionSessionId: null,
};

export function store(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    let caches;
    for (;;) {
      try {
        localStorage.setItem(key, value);
        break;
      } catch (err) {
        // 历史缓存占满配额时，分组偏好只在内存里生效，F5 就丢。按需腾出可重建的缓存再写。
        if (err?.name !== "QuotaExceededError" ||
            ![STORE_KEYS.workspaceGroups, STORE_KEYS.activeWorkspaceGroupTab, STORE_KEYS.hideUngroupedWorkspaces].includes(key)) break;
        caches ??= Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
          .filter((k) => k?.startsWith(HISTORY_CACHE_PREFIX));
        if (!caches.length) break;
        localStorage.removeItem(caches.pop());
      }
    }
  } catch {
    // 隐私模式下 localStorage 可能不可写：会话记忆丢失不算错误
  }
  return null;
}

export function unstore(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // 同上：删不掉就当没存过
  }
}

// ---------- 输入框草稿（F7：按会话/窗口隔离） ----------
// 键由 compose.draftKeyOf 决定：会话=会话 id，还没建会话的新窗口=`n:<cwd>`。
// 隐私模式（localStorage 抛异常）下 store/unstore 静默失败 ⇒ 退化成「刷新即丢」，不是错误；
// 但**切会话不丢**由 `state.draftsByKey`（内存表）保证，见 composer.js#saveDraft/switchDraft。

// ---------- 排队消息（dispatch-r11 W4：逐字照 TUI alt+up 取回语义） ----------
// 排队条数据/交互放这一层的原因：base 层自带 `$` 与 `state`、不能静态 import 兄弟模块
// （net.js 反过来 import 本模块，会成环），所以 `{api, toast, setSubText}` 由 app.js 装配注入
// （同 composer.link 的破环手法）；composer.js 已 779/800 行门，只留 Alt+Up 键位接线。
let queueDeps = { api: null, toast: null, setSubText: null, removeItem: null, renderAttachments: null };

/** 由 app.js 装配：注入 `{api, toast, setSubText, removeItem, renderAttachments}`（不静态 import 兄弟模块，避免成环）。 */
export function linkQueue(deps) {
  queueDeps = { ...queueDeps, ...deps };
}

/** 登记一条排队消息的附件（composer.send 收到 `disposition:"queued"` 时调用；没有附件不占位）。 */
export function recordQueuedAttachments(sessionId, entry = {}) {
  if (!sessionId) return null;
  const record = {
    id: typeof entry.id === "string" && entry.id ? entry.id : null,
    text: String(entry.text ?? ""),
    images: Array.isArray(entry.images) ? entry.images.slice() : [],
    docs: Array.isArray(entry.docs) ? entry.docs.slice() : [],
  };
  if (!record.images.length && !record.docs.length) return null;
  const list = state.queuedAttachments.get(sessionId) ?? [];
  list.push(record);
  state.queuedAttachments.set(sessionId, list);
  return record;
}

/** 编辑前拍一份登记副本（避免 await 期间 SSE queue 帧/回包把记录消费掉）。 */
export function queuedAttachmentSnapshot(sessionId) {
  const list = state.queuedAttachments.get(sessionId) ?? [];
  return list.map((record) => ({
    id: record?.id ?? null,
    text: String(record?.text ?? ""),
    images: [...(record?.images ?? [])],
    docs: [...(record?.docs ?? [])],
  }));
}

/** 按同文本 FIFO 消费掉若干条登记（纯撤回 / 编辑成功 / SSE 队列帧消失时调用；多出/不足不抛）。 */
export function dropQueuedAttachments(sessionId, texts) {
  const list = state.queuedAttachments.get(sessionId);
  if (!list || !Array.isArray(texts)) return;
  for (const text of texts) {
    const index = list.findIndex((record) => String(record?.text ?? "") === String(text ?? ""));
    if (index >= 0) list.splice(index, 1);
  }
  if (!list.length) state.queuedAttachments.delete(sessionId);
}

// 文档附件放回输入区（按 path 去重）；N3：只回填文档，图片不回填。B-35：composer.js#stop 取回也走这里。
export function restoreRestoredAttachments(plan) {
  const docs = Array.isArray(plan?.docs) ? plan.docs : [];
  if (!docs.length) return false;
  const seen = new Set(state.docs.map((doc) => doc?.path));
  const extra = docs.filter((doc) => doc?.path && !seen.has(doc.path));
  if (!extra.length) return false;
  state.docs = [...extra, ...state.docs];
  queueDeps.renderAttachments?.();
  return true;
}

function syncQueueSubText() {
  const n = queueCount(state.queue);
  queueDeps.setSubText?.(n ? t("state.queueSubText", { n }) : "");
}

/** 从 items 里摘掉一条 queued 乐观气泡（DOM 同帧删；注入 removeItem 时走它，否则就地清理）。 */
function dropQueuedEchoItem(item) {
  if (!item) return;
  if (typeof queueDeps.removeItem === "function") {
    queueDeps.removeItem(item);
    return;
  }
  const index = state.items.indexOf(item);
  if (index >= 0) state.items.splice(index, 1);
  item.el?.remove?.();
}

/** 摘掉 items 里对应「已撤回」文本的 queued 乐观气泡（每条只摘一条；不碰非 queued 气泡）。 */
function dropQueuedEchoesForText(text) {
  const value = String(text ?? "");
  if (!value) return;
  const index = queuedEchoIndex(state.items, value);
  if (index >= 0) dropQueuedEchoItem(state.items[index]);
}

// queue-reorder-r1 Stage 2：单飞 in-flight 标记 + 操作 token（切会话/清队列时作废挂起回调）。
let queueMoveInFlight = false;
let queueOpToken = 0;
let queueOpSeq = 0;

function queueReorderWarned() {
  return store(STORE_KEYS.queueReorderWarned) === "1";
}

/** 首次改序/切 kind 的丢失面确认警告（可勾「不再提示」，本地记住）；返回 Promise<boolean>。 */
function confirmQueueReorderLoss() {
  if (queueReorderWarned()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const wrap = document.createElement("div");
    wrap.className = "queue-warn";
    wrap.setAttribute("role", "dialog");
    wrap.innerHTML = '<div class="queue-warn-text"></div><label class="queue-warn-dontask"><input type="checkbox" class="queue-warn-box"></label><div class="queue-warn-actions"><button type="button" class="btn primary queue-warn-ok"></button><button type="button" class="btn queue-warn-cancel"></button></div>';
    wrap.querySelector(".queue-warn-text").textContent = t("state.queueReorderWarn");
    wrap.querySelector(".queue-warn-dontask").append(document.createTextNode(t("state.queueReorderWarnDontAsk")));
    wrap.querySelector(".queue-warn-ok").textContent = t("state.queueReorderWarnOk");
    wrap.querySelector(".queue-warn-cancel").textContent = t("common.cancel");
    const done = (result) => {
      if (result && wrap.querySelector(".queue-warn-box").checked) store(STORE_KEYS.queueReorderWarned, "1");
      wrap.remove();
      resolve(result);
    };
    wrap.querySelector(".queue-warn-ok").addEventListener("click", () => done(true));
    wrap.querySelector(".queue-warn-cancel").addEventListener("click", () => done(false));
    document.body.append(wrap);
  });
}

/** SSE `queue` 帧落地：version 合并 + 附件按 id 对账重排；新帧按 id 摘乐观气泡，旧帧退回文本差。 */
export function applyQueueFrame(ev) {
  const prev = state.queue;
  const snapshot = applyQueueSnapshot(prev, ev, {
    sessionId: state.sessionId,
    queuedAttachments: state.queuedAttachments,
    inFlight: queueMoveInFlight,
  });
  if (snapshot.stale) return queueCount(prev);
  const next = snapshot.queue;
  if (next.items) {
    const nextIds = new Set(next.items.map((row) => row.id));
    for (const row of queueItemsOf(prev)) if (row.id && !nextIds.has(row.id)) dropQueuedEchoesForText(row.text);
  } else {
    for (const text of removedQueueTexts(prev, next)) dropQueuedEchoesForText(text);
  }
  state.queue = next;
  renderQueueBar();
  syncQueueSubText();
  return queueCount(state.queue);
}

/** 切会话/换草稿键时清空排队条（旧会话的队列不得带进新会话；挂起的改序回调作废）。 */
export function clearQueue() {
  const prev = state.queue;
  state.queue = { steering: [], followUp: [] };
  for (const text of removedQueueTexts(prev, state.queue)) dropQueuedEchoesForText(text);
  queueOpToken += 1;
  queueMoveInFlight = false;
  renderQueueBar();
  syncQueueSubText();
}

/** 输入框上方排队条：新帧两段分组（插队/排队）+ ↑↓/kind 切换/来源徽标；既有 ×/✎/撤回并编辑不回归。 */
export function renderQueueBar() {
  const box = $("queue-bar");
  if (!box) return;
  const rows = queueItemsOf(state.queue);
  const supportsReorder = queueSupportsReorder(state.queue);
  box.textContent = "";
  const addRow = (row) => {
    const item = document.createElement("div");
    item.className = "queue-item";
    item.dataset.kind = row.kind;
    item.dataset.index = String(row.index);
    if (row.id) item.dataset.id = row.id;
    const tag = document.createElement(supportsReorder ? "button" : "span");
    tag.className = supportsReorder ? "queue-kind queue-kind-toggle" : "queue-kind";
    tag.textContent = row.kind === "steering" ? t("state.queueKindSteering") : t("state.queueKindQueue");
    if (supportsReorder) {
      const target = row.kind === "steering" ? t("state.queueKindQueue") : t("state.queueKindSteering");
      tag.type = "button";
      tag.title = t("state.queueKindSwitchTitle", { kind: target });
      tag.setAttribute("aria-label", t("state.queueKindSwitchAria", { text: row.text, kind: target }));
      tag.disabled = row.locked === true || queueMoveInFlight;
      tag.addEventListener("click", () => toggleQueuedItemKind(row.id));
    }
    const text = document.createElement("span");
    text.className = "queue-text";
    text.textContent = row.text;
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "queue-edit-one";
    edit.textContent = "✎";
    edit.title = t("state.queueEditTitle");
    edit.setAttribute("aria-label", t("state.queueEditAria", { text: row.text }));
    edit.style.cssText = "flex:none;padding:0 4px;background:none;border:none;color:var(--fg-dim);cursor:pointer;font-size:12px;line-height:1.2";
    edit.addEventListener("click", () => editQueuedItem(row.kind, row.index));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "queue-remove";
    remove.textContent = "×";
    remove.title = t("state.queueRemoveTitle");
    remove.setAttribute("aria-label", t("state.queueRemoveAria", { text: row.text }));
    remove.addEventListener("click", () => removeQueuedItem(row.kind, row.index));
    edit.disabled = remove.disabled = queueMoveInFlight;
    const parts = [tag];
    const badge = sourceBadgeOf(row);
    if (badge) {
      const badgeEl = document.createElement("span");
      badgeEl.className = "queue-source";
      badgeEl.textContent = badge;
      parts.push(badgeEl);
    }
    parts.push(text);
    if (supportsReorder) {
      const count = rows.filter((r) => r.kind === row.kind).length;
      const moveBtn = (cls, label, titleKey, ariaKey, delta) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `queue-move ${cls}`;
        b.textContent = label;
        b.title = t(titleKey);
        b.setAttribute("aria-label", t(ariaKey, { text: row.text }));
        b.disabled = row.locked === true || queueMoveInFlight || (delta < 0 ? row.index <= 0 : row.index >= count - 1);
        b.addEventListener("click", () => moveQueuedItem(row.id, row.kind, row.index + delta));
        return b;
      };
      parts.push(
        moveBtn("queue-move-up", "↑", "state.queueMoveUpTitle", "state.queueMoveUpAria", -1),
        moveBtn("queue-move-down", "↓", "state.queueMoveDownTitle", "state.queueMoveDownAria", 1),
      );
    }
    parts.push(edit, remove);
    item.append(...parts);
    return item;
  };
  if (supportsReorder) {
    for (const kind of ["steering", "followUp"]) {
      const group = rows.filter((row) => row.kind === kind);
      if (!group.length) continue;
      const head = document.createElement("div");
      head.className = "queue-group-head";
      head.dataset.kind = kind;
      head.textContent = t(kind === "steering" ? "state.queueGroupSteering" : "state.queueGroupQueue", { n: group.length });
      box.append(head);
      for (const row of group) box.append(addRow(row));
    }
  } else {
    for (const row of rows) box.append(addRow(row));
  }
  if (rows.length) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.id = "btn-queue-edit";
    edit.className = "queue-edit";
    edit.textContent = t("state.queueEditAll");
    edit.title = t("state.queueEditAllTitle");
    edit.disabled = queueMoveInFlight;
    edit.addEventListener("click", dequeueAll);
    box.append(edit);
  }
  box.hidden = !rows.length;
}

function makeQueueOpId() {
  queueOpSeq += 1;
  return `web-${Date.now().toString(36)}-${queueOpSeq}`;
}

/** 409 无 `error.data.current` 时的回退：读 `GET /queue` 快照（不触发 clear）；拿不到就等下一帧。 */
async function refreshQueueSnapshot(sessionId, token) {
  try {
    const data = await queueDeps.api(endpointPath("session-queue-get", { id: sessionId }));
    if (token !== queueOpToken || state.sessionId !== sessionId) return;
    if (!data || !Array.isArray(data.items)) return;
    const merged = applyQueueSnapshot(state.queue, data, { sessionId, queuedAttachments: state.queuedAttachments });
    if (!merged.stale) state.queue = merged.queue;
  } catch {
    // 读不到就等下一帧权威 queue 帧收敛
  }
}

/** 改序/切 kind 执行：丢失面警告闸门 → 乐观重排 → POST /queue/move → 收敛/409 回滚/500 回滚 toast。 */
async function runQueueMove(plan) {
  const sessionId = state.sessionId;
  if (!sessionId || !plan || plan.noop || queueMoveInFlight) return;
  if (!queueSupportsReorder(state.queue)) return; // 旧服务端帧（无 items）：新控件不展示也不弹警告
  if (!(await confirmQueueReorderLoss())) return;
  if (state.sessionId !== sessionId || queueMoveInFlight) return;
  const prevQueue = state.queue;
  const token = ++queueOpToken;
  queueMoveInFlight = true;
  const optimistic = applyQueueSnapshot(prevQueue, queueWithRows(prevQueue, plan.next), {
    sessionId,
    queuedAttachments: state.queuedAttachments,
  });
  if (!optimistic.stale) state.queue = optimistic.queue;
  renderQueueBar();
  syncQueueSubText();
  const body = queueMoveRequestBody(plan, prevQueue.version, makeQueueOpId());
  try {
    const data = await queueDeps.api(endpointPath("session-queue-move", { id: sessionId }), { method: "POST", body });
    if (token !== queueOpToken || state.sessionId !== sessionId) return;
    const merged = applyQueueSnapshot(state.queue, data, { sessionId, queuedAttachments: state.queuedAttachments });
    if (!merged.stale) state.queue = merged.queue;
  } catch (err) {
    if (token !== queueOpToken || state.sessionId !== sessionId) return;
    state.queue = prevQueue;
    applyQueueSnapshot(prevQueue, prevQueue, { sessionId, queuedAttachments: state.queuedAttachments });
    if (err?.code === "queue_conflict") {
      const current = err?.data?.current;
      if (current) {
        const merged = applyQueueSnapshot(state.queue, current, { sessionId, queuedAttachments: state.queuedAttachments });
        if (!merged.stale) state.queue = merged.queue;
      } else {
        await refreshQueueSnapshot(sessionId, token);
      }
      queueDeps.toast?.(t("state.queueConflictRefreshed"));
    } else if (err?.code === "queue_entry_not_movable") {
      queueDeps.toast?.(t("state.queueNotMovable"));
    } else if (err?.code === "invalid_queue_move") {
      // 复核 P2-4：known:false（hub 重启/影子重建）用 id 改序被 400 拒绝 → 刷新快照降级。
      await refreshQueueSnapshot(sessionId, token);
      queueDeps.toast?.(t("state.queueSnapshotRefreshed"));
    } else {
      queueDeps.toast?.(t("state.queueMoveFailed", { message: err?.message ?? String(err) }));
    }
  } finally {
    if (token === queueOpToken) queueMoveInFlight = false;
    renderQueueBar();
    syncQueueSubText();
  }
}

/** ↑/↓ 同 kind 改序（按 id 定位；plan 来自纯函数 movePlan）。 */
export function moveQueuedItem(id, toKind, toIndex) {
  return runQueueMove(movePlan(queueItemsOf(state.queue), id, toKind, toIndex));
}

/** 切 kind（请求省略 to.index，服务端按「保持原相对位置」钳制；本地乐观用同一公式）。 */
export function toggleQueuedItemKind(id) {
  return runQueueMove(toggleKindPlan(queueItemsOf(state.queue), id));
}

/** 单条 ×：撤回并刷新队列，不动输入区。 */
export function removeQueuedItem(kind, index) {
  return retractQueuedItem(kind, index, false);
}

/** 单条编辑：撤回后把原文放在草稿前，只回填文档，不回填图片（N3）。 */
export function editQueuedItem(kind, index) {
  return retractQueuedItem(kind, index, true);
}

async function retractQueuedItem(kind, index, edit) {
  const { sessionId, draftKey } = state;
  if (!sessionId) return;
  // SSE 可能先于 HTTP 移除目标，原下标此时已经指向下一条。只用点击时的行和附件。
  const row = queueItemsOf(state.queue).find((r) => r.kind === kind && r.index === index);
  if (!row) return;
  const records = edit ? queuedAttachmentSnapshot(sessionId).filter((record) =>
    record.text === row.text && (!row.id || !record.id || record.id === row.id)) : null;
  try {
    const data = await queueDeps.api(endpointPath("session-queue-remove", { id: sessionId }), {
      method: "POST",
      // 有 id 时不附旧下标，避免目标已消失时服务端回退到同位置的另一条。
      body: row.id ? { id: row.id } : { kind, index },
    });
    if (state.sessionId !== sessionId || state.draftKey !== draftKey) return;
    applyQueueFrame(data);
    if (!edit) return;
    const input = $("prompt");
    const plan = dequeuePlan({ [row.kind]: [row.text] }, input?.value ?? "", records);
    if (input) {
      input.value = plan.text;
      restoreRestoredAttachments(plan);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus?.();
    }
    queueDeps.toast?.(t("state.queueRestoredOne"));
  } catch (err) {
    if (state.sessionId !== sessionId || state.draftKey !== draftKey) return;
    queueDeps.toast?.(t("state.queueRemoveFailed", { message: err.message }));
  }
}

/**
 * 「撤回并编辑」/ Alt+Up：`POST /queue/clear` 取回全部队列 → `dequeuePlan` 把队列文本拼在草稿**之前**
 * 回填输入框（派发 `input` 事件让 composer 的边打边存/autosize/补全走同一条路）；0 条只提示不碰草稿。
 */
export async function dequeueAll() {
  if (!state.sessionId) {
    queueDeps.toast?.(t("state.queueNone"));
    return;
  }
  const input = $("prompt");
  const sessionId = state.sessionId;
  const records = queuedAttachmentSnapshot(sessionId);
  try {
    const data = await queueDeps.api(endpointPath("session-queue-clear", { id: state.sessionId }), { method: "POST", body: {} });
    clearQueue();
    renderQueueBar();
    syncQueueSubText();
    const plan = dequeuePlan(data, input?.value ?? "", records);
    // N3 根因 3：`/queue/clear` 成功即消费本次登记快照 —— 0 条分支也要清干净，否则残留记录
    // 会被后续同文本排队项认领并把旧图片弹回（多出/不足不抛；本次没登记的别的项不动）。
    dropQueuedAttachments(sessionId, records.map((record) => record.text));
    if (plan.count === 0) {
      queueDeps.toast?.(t("state.queueNone"));
      return;
    }
    if (input) {
      input.value = plan.text;
      restoreRestoredAttachments(plan);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus?.();
    }
    queueDeps.toast?.(t("state.queueRestored", { count: plan.count }));
  } catch (err) {
    queueDeps.toast?.(t("state.queueRemoveFailed", { message: err.message }));
  }
}
