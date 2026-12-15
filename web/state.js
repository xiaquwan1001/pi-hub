// pi hub 网页端的底座：跨模块共享的常量 / 可变状态 / localStorage 封装。
// 这一层不 import 任何兄弟模块（其他模块都 import 它，反过来会成环）。


export const $ = (id) => document.getElementById(id);

/**
 * 桌面断点：必须与 style.css 里 `.drawer` 常驻侧栏的 `@media (min-width: 900px)` 一致。
 * 宽屏时抽屉是布局的一部分（CSS 里没有折叠态时强制显示），Esc 不把它关掉；
 * 折叠/展开只由顶栏 ☰ 与侧栏内按钮切换（折叠态记在 localStorage）。
 */
const WIDE_QUERY = "(min-width: 900px)";

export const isWideScreen = () => window.matchMedia(WIDE_QUERY).matches;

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
  /** 会话已读时间戳（id → epoch ms，JSON）：抽屉「完成未读」蓝点用（对齐安卓 readAt）。 */
  readAt: "pihub.readAt",
  /** 已「收起全部过程」的会话（id → 1，JSON）：顶栏 ⋯ 那一条的开关状态（见 model.js#parseProcessFolded）。 */
  processFolded: "pihub.processFolded",
  /** 执行中发送方式（r11-boot-steer 契约 B 指定的键名，不是 `pihub.*`）：`steer` 插队 / `followUp` 排队。 */
  streamingSendMode: "pi-hub.streamingSendMode",
  /** 抽屉工作区排序档（ui-r18 T3，X7）：`recent` / `interaction` / `size`，坏值回落 interaction。 */
  workspaceSort: "pihub.workspaceSort",
};

/** sessionStorage：上次是否已登录（只为决定首帧画哪屏）。 */
export const AUTHED_KEY = "pihub.authed";

export const COMMAND_TTL_MS = 5 * 60 * 1000;

export const IMAGE_MAX_EDGE = 1568;

export const IMAGE_QUALITY = 0.82;

// 跨端统一值（单一真源 .pi/plans/cross-platform/INTERACTION-SPEC.md X2/X3；与安卓同值）：
//   断线续租 30s、流式增量渲染节流 80ms。SSE 判死 75s / 探活 15s 与重连退避在
//   `web/stream.js`（连接层单测钉住），这里不再抄一份。
export const LEASE_INTERVAL_MS = 30_000;

export const DELTA_FLUSH_MS = 80;

// X1 长按阈值（与安卓 Compose `combinedClickable` 默认 400ms 同值；INTERACTION-SPEC X1）。
export const LONG_PRESS_MS = 400;

// 历史分页（X5）：首屏/每页的原始消息条数、本地缓存上限与保留期。
export const HISTORY_PAGE_SIZE = 60;

/**
 * 上翻自动加载阈值（px）：`#messages.scrollTop` 掉进这一屏就从上面 prepend 一页
 * （PLAN r5 §0.2-S2：网页原来只有常驻按钮、翻到头也不自动拉）。到底后 `historyHasMore=false` 自己停。
 */
export const OLDER_SCROLL_THRESHOLD_PX = 600;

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
   * 搜索补拉链自己的命中总数（`/v1/sessions?q=...` 的 `total`，dispatch-r11 W2）：
   * 与全局 `sessionTotal` 分离，补拉不再把 `sessionTotal` 污染成命中数。
   */
  searchTotal: 0,
  /** 已载入窗口之外还有会话（`/v1/sessions.truncated`；D4：读进 hasMore 判据，见 model-view.js#hasOlderSessions）。 */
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
  /**
   * 当前会话是否「只读打开中」（peek-mode-r1：`detail` 说不能连 /events）。
   * 发送成功（服务端 `claimed:true`）时据此决定要不要弹「已接管」—— 已经实时/桌面 attach 时不弹。
   */
  peeking: false,
  /** 已经「发送即接管」过的会话 id：晚到的 peek 快照不许再把刚接上的流停掉（与安卓 claimedLive 同口径）。 */
  claimedFor: null,
  /** 断线期间的 /lease 续租定时器与目标会话。 */
  leaseTimer: null,
  leaseSessionId: null,
  commands: null,
  slash: { open: false, items: [], active: 0, from: -1, to: -1 },
  /**
   * 当前会话的排队消息（dispatch-r11 W4）：SSE `queue` 帧的 `{steering, followUp}` 两列表原样落这里；
   * 读写口径只在 `applyQueueFrame` / `removeQueuedItem` / `dequeueAll` / `clearQueue`。
   */
  queue: { steering: [], followUp: [] },
  /**
   * 正在朗读的那条消息（`speechSynthesis` 同一时刻只该有一条）：
   * 上下文菜单（dialogs）写它，本轮操作行的「朗读/停止」文案（messages）读它 —— 跨模块共享，所以放在这里。
   */
  speakingItem: null,
};

export function store(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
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
let queueDeps = { api: null, toast: null, setSubText: null };

/** 由 app.js 装配：注入 `{api, toast, setSubText}`（不静态 import net/sessions，避免成环）。 */
export function linkQueue(deps) {
  queueDeps = { ...queueDeps, ...deps };
}

/** `queue` SSE 帧 / `/queue/*` 回包 → `{steering, followUp}` 两个字符串列表（坏形状归一成空）。 */
export function normalizeQueueFrame(raw) {
  const list = (value) => (Array.isArray(value) ? value.map((item) => (typeof item === "string" ? item : "")) : []);
  return { steering: list(raw?.steering), followUp: list(raw?.followUp) };
}

/** 排队条总数（会话副标题 `排队 N 条` 同口径）。 */
export function queueCount(queue) {
  const normalized = normalizeQueueFrame(queue);
  return normalized.steering.length + normalized.followUp.length;
}

/** 排队条的行数据：steering 在前、followUp 在后（与 TUI 取回顺序一致），每行带 kind/index 供单条撤回。 */
export function queueRows(queue) {
  const normalized = normalizeQueueFrame(queue);
  return [
    ...normalized.steering.map((text, index) => ({ kind: "steering", index, text })),
    ...normalized.followUp.map((text, index) => ({ kind: "followUp", index, text })),
  ];
}

/**
 * 「撤回并编辑」的回填计划（逐字照 TUI `restoreQueuedMessagesToEditor`，PLAN r11 D6 冻结口径）：
 * `[steering..., followUp...]` 以空行（`\n\n`）连接，**排在当前草稿之前**；0 条时草稿原样不动。
 * 空/纯空白草稿不产生尾随空行（与 TUI 的 `filter(t => t.trim())` 同义）。
 */
export function dequeuePlan(queue, currentText = "") {
  const rows = queueRows(queue);
  const draft = typeof currentText === "string" ? currentText : "";
  if (!rows.length) return { count: 0, text: draft };
  const queued = rows.map((row) => row.text).join("\n\n");
  const text = [queued, draft].filter((part) => part.trim()).join("\n\n");
  return { count: rows.length, text };
}

function syncQueueSubText() {
  const n = queueCount(state.queue);
  queueDeps.setSubText?.(n ? `排队 ${n} 条` : "");
}

/** SSE `queue` 帧落地：更新 state.queue、重画排队条与会话副标题；返回排队条数（测试夹具也走这里）。 */
export function applyQueueFrame(ev) {
  state.queue = normalizeQueueFrame(ev);
  renderQueueBar();
  syncQueueSubText();
  return queueCount(state.queue);
}

/** 切会话/换草稿键时清空排队条（旧会话的队列不得带进新会话）。 */
export function clearQueue() {
  state.queue = { steering: [], followUp: [] };
  renderQueueBar();
  syncQueueSubText();
}

/** 输入框上方排队条：每条 × 撤该条（`POST /queue/remove`），条尾「撤回并编辑」= 取回全部。 */
export function renderQueueBar() {
  const box = $("queue-bar");
  if (!box) return;
  const rows = queueRows(state.queue);
  box.textContent = "";
  for (const row of rows) {
    const item = document.createElement("div");
    item.className = "queue-item";
    item.dataset.kind = row.kind;
    item.dataset.index = String(row.index);
    const tag = document.createElement("span");
    tag.className = "queue-kind";
    tag.textContent = row.kind === "steering" ? "插队" : "排队";
    const text = document.createElement("span");
    text.className = "queue-text";
    text.textContent = row.text;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "queue-remove";
    remove.textContent = "×";
    remove.title = "撤回这条排队消息";
    remove.setAttribute("aria-label", `撤回这条排队消息：${row.text}`);
    remove.addEventListener("click", () => removeQueuedItem(row.kind, row.index));
    item.append(tag, text, remove);
    box.append(item);
  }
  if (rows.length) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.id = "btn-queue-edit";
    edit.className = "queue-edit";
    edit.textContent = "撤回并编辑";
    edit.title = "撤回全部排队消息并放回输入框（Alt+↑）";
    edit.addEventListener("click", dequeueAll);
    box.append(edit);
  }
  box.hidden = !rows.length;
}

/** 单条 ×：`POST /queue/remove {kind, index}`，用回包（剩余队列）重画。 */
export async function removeQueuedItem(kind, index) {
  if (!state.sessionId) return;
  try {
    const data = await queueDeps.api(`/v1/sessions/${state.sessionId}/queue/remove`, {
      method: "POST",
      body: { kind, index },
    });
    state.queue = normalizeQueueFrame(data);
    renderQueueBar();
    syncQueueSubText();
  } catch (err) {
    queueDeps.toast?.(`撤回排队消息失败：${err.message}`);
  }
}

/**
 * 「撤回并编辑」/ Alt+Up：`POST /queue/clear` 取回全部队列 → `dequeuePlan` 把队列文本拼在草稿**之前**
 * 回填输入框（派发 `input` 事件让 composer 的边打边存/autosize/补全走同一条路）；0 条只提示不碰草稿。
 */
export async function dequeueAll() {
  if (!state.sessionId) {
    queueDeps.toast?.("没有可撤回的排队消息");
    return;
  }
  const input = $("prompt");
  try {
    const data = await queueDeps.api(`/v1/sessions/${state.sessionId}/queue/clear`, { method: "POST", body: {} });
    state.queue = { steering: [], followUp: [] };
    renderQueueBar();
    syncQueueSubText();
    const plan = dequeuePlan(data, input?.value ?? "");
    if (plan.count === 0) {
      queueDeps.toast?.("没有可撤回的排队消息");
      return;
    }
    if (input) {
      input.value = plan.text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus?.();
    }
    queueDeps.toast?.(`已取回 ${plan.count} 条排队消息`);
  } catch (err) {
    queueDeps.toast?.(`撤回排队消息失败：${err.message}`);
  }
}
