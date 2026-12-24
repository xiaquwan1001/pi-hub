import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { PI_BIN } from "./config.mjs";
import { extensionPlan, isSessionExtensions, piArgs } from "./pi-args.mjs";
import { BridgeServer, bridgeEnvFor, stripBridgeEnv, BRIDGE_UNKNOWN_REQUEST_CODE } from "./bridge-server.mjs";
import { killChildTree, piSpawnSpec, processGroupSpawnOptions } from "./pi-spawn.mjs";
import { readOwner, livePlan } from "./session-owner.mjs";
import { PREVIEW_MAX, countersFromMessages, findUserMessageEntryId, projectMessageBlocks, readFilePreview, readHistory } from "./sessions-index.mjs";
import { mintSessionToken, revokeSessionToken } from "./session-token.mjs";
import { CONNECTION } from "./protocol.mjs";
import { attachmentsOf } from "./attachments.mjs";

/**
 * pi 的 `get_state()` / `fork` 回给 hub 的 `sessionFile` 是**相对 pi 自己的 cwd** 的
 * （`cwd=/home/u/proj` ⇒ `.pi/sessions/<ts>_<id>.jsonl`）。hub 进程的 cwd 是**另一个目录**，
 * 直接拿它去 `readHistory` / `readOwner` / 读预览都会 ENOENT，而这个空读会被当成「文件还没落盘」：
 * 表现是 live 会话 `GET /history` 退化成 RPC `get_messages`（大数据量下 10 s 超时 ⇒ 网页打开
 * 原会话一片空白），以及 owner 指针判活/预览静默失效。所以进 LiveSession 之前一律按会话
 * `cwd` 解析成绝对路径（已经是绝对的保持原样）。
 * @param {string|null|undefined} cwd 会话工作目录（pi 子进程的 cwd）
 * @param {string|null|undefined} file pi 报告的会话文件
 * @returns {string|null}
 */
export function resolveSessionFile(cwd, file) {
  if (!file) return null;
  if (path.isAbsolute(file)) return file;
  return path.resolve(cwd || process.cwd(), file);
}

/** 环形回放窗口（真源 = 契约 `connection.stream.replay.ringMax`）。 */
const RING_MAX = CONNECTION.ringMax;
/** 需要用户回答的扩展 UI 方法；其余按 fire-and-forget 处理。 */
const UI_DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
/**
 * 扩展没给 timeout 时，pending 表保留多久。到期后 hub 主动回 `cancelled:true`（fail-closed 二次兜底）
 * 并从 pending 删除，之后回答判 409。带 timeout 时 TTL = timeout + 5s（先由 pi 宿主按扩展 timeout 兜底）。
 */
const UI_PENDING_TTL_MS = 15 * 60 * 1000;
const CMD_TIMEOUT_MS = 30000;
/**
 * 只读命令：不碰会话文件，**不做**写保护检查。
 * 其余命令写前做一次 owner 指针冲突检查（见 `#assertOwnerFree`）——
 * 手机端轮询状态/历史不应该因为桌面开着会话而 409。
 */
const READ_ONLY_COMMANDS = new Set([
  "get_state",
  "get_messages",
  "get_session_stats",
  "get_entries",
  "get_available_thinking_levels",
  "export_html",
]);
/** message_update 顶层 usage 的最小发送间隔。 */
export const USAGE_THROTTLE_MS = 500;
/**
 * 「内容事件」类型：只有这些事件推进 `lastContentAt`（会话内容时间）。
 * 只读 RPC response（get_state/get_entries/get_session_stats…）、lease、心跳、liveness 扫描
 * 走 `touch()` 推 `lastActivity`，**不算**内容 —— `lastContentAt` 是 live 帧 `updatedAt`
 * 的口径（客户端未读绿点/最近活跃排序按它判读），`lastActivity` 仍只服务淘汰/staleActiveMs。
 */
export const CONTENT_EVENT_TYPES = new Set([
  "user_message",
  "assistant_start",
  "assistant_message",
  "text_delta",
  "thinking_delta",
  "text_end",
  "thinking_end",
  "tool_call",
  "tool_start",
  "tool_progress",
  "tool_end",
  "turn_end",
  "agent_end",
  "settled",
  "compaction_end",
  "entry_appended",
]);
/**
 * spawn 的 `user_message` 落盘竞态窗口：pi 在 `message_end(user)` 事件之后才把该 user 条目 append 进
 * 会话文件，hub 收到事件时立刻读尾窗通常还没写完，所以短重试拿正式 `entryId`；超时降级旧行为（不带
 * entryId，不阻塞后续 assistant/tool 事件）。
 */
export const USER_ENTRY_ID_TIMEOUT_MS = 300;
export const USER_ENTRY_ID_RETRY_MS = 20;

/**
 * 写保护冲突判定（唯一真源 = `pi-session-integrity/core` 的 owner 指针）：
 * 有活主人、且不是本进程、也不是本会话的 pi 子进程、且它的 `mode` 是 `owner` ⇒ 返回它。
 * 无指针 / 死指针（可接管）/ 指针就是自己 / 活 `mode:viewer`（只是打开着）⇒ null
 * （fail-open 到 spawn 或直接写；viewer 的写就是 auto-upgrade = spawn + 抢指针）。
 *
 * mode 语义只有一份：`livePlan()`（与 `registry.open` 的 attach/viewer 判定同一个口）——
 * 两处各写一套是本文件与 `registry.mjs` 之间的漂移点，改动必须落在 `session-owner.mjs`。
 * @param {string|null} sessionFile
 * @param {{childPid?:number|null}} [opts]
 * @returns {{owner:object, reason:string}|null}
 */
export function ownerConflict(sessionFile, { childPid = null } = {}) {
  if (!sessionFile) return null;
  const plan = livePlan(readOwner(sessionFile), { childPid });
  if (plan.kind !== "attach") return null;
  return { owner: plan.owner, reason: plan.reason };
}
/** entry_appended 的 entry 序列化上限，超过则降级为 {type,id,truncated:true}。 */
export const ENTRY_APPENDED_MAX_BYTES = 8192;

/**
 * 未知 pi 事件计数（进程级）。
 * pi 升级改名/新增事件时，hub 的 switch 会落到 default 分支：不静默丢弃，计数后由
 * Registry 聚合到 `/v1/health.unknownEvents` —— 漂移的第一眼证据。
 * 进程级（而不是按会话）是因为会话会被回收，而「这个 hub 见过多少不认识的事件」不该被回收掉。
 */
const unknownEvents = { total: 0, byType: new Map() };

/**
 * 仍由本进程负责回收的会话子进程组（POSIX 上 pgid = 子进程 pid，见 pi-spawn#processGroupSpawnOptions）。
 * hub 进程意外退出（硬闸 process.exit / 未捕获异常）时兜底整组 SIGKILL，
 * 防止工具子进程（gradle daemon / headless 浏览器等）以 ppid=1 继续留在 hub service cgroup。
 */
const activeProcessGroups = new Set();
/** POSIX 上会话子进程才自成进程组（Windows 走 taskkill /T，没有进程组信号）。 */
const PROCESS_GROUPS = processGroupSpawnOptions().detached;
if (PROCESS_GROUPS) {
  process.on("exit", () => {
    for (const pid of activeProcessGroups) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // 组已全部退出
      }
    }
  });
}

/** 记一条不认识的事件类型（type 可能缺失，统一记成 "(missing type)"）。 */
export function noteUnknownEvent(type) {
  unknownEvents.total += 1;
  const key = typeof type === "string" && type ? type : "(missing type)";
  unknownEvents.byType.set(key, (unknownEvents.byType.get(key) ?? 0) + 1);
}

/** 只读快照：`total` 进 /v1/health，`byType` 供日志/排查。 */
export function unknownEventStats() {
  return { total: unknownEvents.total, byType: Object.fromEntries(unknownEvents.byType) };
}

/**
 * 子进程环境：在父环境之上叠 hub 的标记（只有这两项，别把别的配置塞进来）。
 *
 * `PI_HUB_BOOT` 只在「这次 spawn 由开机拉起」时出现（插件调度器 → `POST /v1/sessions {boot:true}`）。
 * 它是给**会话内插件**的判据（区分「开机拉起」与「手机/桌面手开」）；hub 自己不读它、不落盘、
 * 不进 `admin.json` 的恢复路径 —— 所以断电/重启后不会「带过去」，跨天重投的幂等由插件侧保证。
 * 抽成纯函数是为了能在不起真 pi 的前提下单测（`test/usage.mjs` 等接线用例）。
 */
/**
 * hub 的 base URL（`PI_HUB_URL` 的值）：server 真正 listen 之后用 [setHubBaseUrl] 设一次，
 * 此后所有 spawn 出来的会话都带这个 env。放模块级是因为 `requireLive()` 等 spawn 点是模块级函数，
 * 拿不到 createServer() 作用域里的闭包。
 */
let hubBaseUrl = null;

/** server 绑定端口后调用（`http://<host>:<port>`，通配监听已归一成回环）。 */
export function setHubBaseUrl(url) {
  hubBaseUrl = typeof url === "string" && /^https?:\/\//.test(url) ? url : null;
}

export function liveSessionEnv({ boot, token, url, bridge } = {}, base = process.env) {
  // sudo bridge env 卫生（P1-2）：无条件剥离继承的 `PI_ARCHIMEDES_BRIDGE*` / `PI_SUBAGENT_SOCKET`，
  // 仅当本会话 bridge active 时叠加自己的 4 个 env；不改入参 base 与 process.env。
  const env = stripBridgeEnv(base);
  delete env.PI_HUB_SUDO_BRIDGE;
  env.PI_HUB = "1";
  if (boot === true) env.PI_HUB_BOOT = "1";
  // hub 自己的 base URL：插件（pi-agent-handoff 等）靠它找 `/v1/handoff`，不用去猜 listen.json。
  // 只认显式传入的值（serve 用真实绑定地址算好再传），不在这里读配置猜。
  if (typeof url === "string" && /^https?:\/\//.test(url)) env.PI_HUB_URL = url;
  // 窄令牌（`src/session-token.mjs`）：只够调 `/v1/handoff*` 与 prompt/abort/lease。
  // 主令牌不注入：插件要更高的权限得显式读 `~/.config/pi-hub/token`（那是它自己的选择）。
  if (typeof token === "string" && token) env.PI_HUB_TOKEN = token;
  const bridgeRequested = bridge !== undefined && bridge !== null;
  const sudoOff = String(base?.PI_HUB_SUDO_BRIDGE ?? "").trim().toLowerCase() === "off";
  const bridgeActive =
    !sudoOff &&
    bridge?.active === true &&
    typeof bridge.socketPath === "string" &&
    bridge.socketPath.length > 0 &&
    typeof bridge.token === "string" &&
    bridge.token.length > 0;
  if (bridgeActive) {
    Object.assign(env, bridgeEnvFor({ socketPath: bridge.socketPath, token: bridge.token, pid: process.pid }));
    env.PI_HUB_SUDO_BRIDGE = "active";
  } else if (bridgeRequested || sudoOff) {
    // 显式传了 bridge 但非 active / PI_HUB_SUDO_BRIDGE=off：gate 降级，且一个 bridge env 都没有。
    env.PI_HUB_SUDO_BRIDGE = "gate";
  }
  return env;
}

/**
 * BridgeServer 结算 info → 契约 `bridge_resolved.outcome` 枚举：
 * confirmed / declined / password_provided / cancelled / timeout / peer_closed / error。
 * BridgeServer 对“成功答复”统一记 `answered`，这里按 method 区分 confirm / password（不含密码）。
 */
function bridgeResolvedOutcome(res) {
  const outcome = String(res?.outcome ?? "");
  if (outcome === "answered") {
    if (res?.method === "password") return "password_provided";
    if (res?.method === "confirm") return "confirmed";
    return "error";
  }
  if (outcome === "declined" || outcome === "cancelled" || outcome === "timeout" || outcome === "peer_closed" || outcome === "error") {
    return outcome;
  }
  return "error";
}

/** 把一个 pi RPC 子进程包装成「一写」会话：命令相关 + 事件规整 + 环形缓冲。 */
export class LiveSession {
  /**
   * @param {{id:string, cwd:string, name?:string|null, model?:string|null, sessionFile?:string|null, boot?:boolean,
   *          extensions?:"all"|"none"|null, log?:(...a:any[])=>void}} opts
   */
  constructor(opts) {
    this.id = opts.id;
    this.cwd = opts.cwd;
    this.name = opts.name ?? null;
    this.model = opts.model ?? null;
    /** 只影响 spawn 时的 env（`liveSessionEnv`），不进 `snapshot()`：那是会话行的常驻形状。 */
    this.boot = opts.boot === true;
    /**
     * per-session 扩展请求（`POST /v1/sessions {extensions:"all"|"none"}`；null = 未传，走 env
     * `PI_HUB_EXTENSIONS`）。只在本次 spawn 的参数里生效，运行中不可改。
     */
    this.extensionsRequested = isSessionExtensions(opts.extensions) ? opts.extensions : null;
    /** spawn 实际生效的扩展口径（snapshot 回显的真相；`start()` 用同一份 `extensionPlan` spawn）。 */
    this.extensionsPlan = extensionPlan({ session: this.extensionsRequested });
    /**
     * 会话窄令牌：只进子进程 env（`PI_HUB_TOKEN`），**不进 `snapshot()`/任何 API 输出**。
     * attach 的会话不 spawn ⇒ 由 `AttachedSession` 保持 null（没有子进程就没有注入面）。
     */
    this.hubToken = opts.token ?? (opts.noToken === true ? null : mintSessionToken(this.id));
    /** hub 的 base URL（`PI_HUB_URL`，只进子进程 env）：插件据此调 `/v1/handoff`。 */
    this.hubUrl = typeof opts.url === "string" ? opts.url : hubBaseUrl;
    /**
     * 会话首条用户消息（截断 `PREVIEW_MAX`）。会话列表里「未命名会话」的标题来源：
     * 没落盘 / 刚落盘还没写用户消息的 live 行拿不到文件里的 `preview`，只能靠这里。
     */
    this.firstUserText = null;
    // 见 `resolveSessionFile`：相对路径按会话 cwd 归一，否则 hub 在自己的 cwd 下读不到文件。
    this.sessionFile = resolveSessionFile(this.cwd, opts.sessionFile ?? null);
    this.log = opts.log ?? (() => {});
    this.startedAt = Date.now();
    this.lastActivity = Date.now();
    /**
     * 会话内容时间（毫秒；0 = 还没有任何内容事件）：只在真实内容/轮次事件推进（见 CONTENT_EVENT_TYPES）。
     * 与 lastActivity 分离：只读 RPC response / lease / 心跳会 touch() lastActivity，但绝不能刷新它，
     * 否则刚读过的会话会被 live 帧的 updatedAt 推成「已完成未读」。
     */
    this.lastContentAt = 0;
    this.seq = 0;
    /**
     * seq 的「命名空间」：seq 从 1 开始、只在本对象内单调。hub 重启（或会话被回收后重建）
     * 会得到一个新对象、seq 重新从 1 数，而客户端是拿 `since=lastSeq` 重连并按 seq 去重的
     * ⇒ 旧游标比新 seq 大，新事件会被**整段丢掉**（2026-12-10 用户报：重启后网页里用户
     * 消息不出现，必须刷新）。`/events` 的 `live` 边界帧带这个值，客户端见到换 epoch 就重置游标。
     */
    // 用 UUID 而不是 `pid-startedAt`：同一毫秒建两个会话对象会撞号（测试实测撞过）。
    this.epoch = `${process.pid}:${randomUUID()}`;
    /** @type {any[]} */
    this.ring = [];
    /** @type {Set<(ev:any)=>void>} */
    this.subscribers = new Set();
    this.pending = new Map();
    this.cmdSeq = 0;
    /** 扩展 UI 对话框请求：uiId -> {method, at, timer}。回答后删除；到期回 cancelled 并删除，之后回答判 409。 */
    this.uiPending = new Map();
    /** 正在执行的工具：toolCallId -> {name, args, startedAt, preview}。用于重连补状态。 */
    this.activeTools = new Map();
    /** 会话级 sudo bridge（`src/bridge-server.mjs`，DESIGN sudo-bridge-r1 §3.2）：仅 LiveSession spawn 时创建。 */
    this.bridge = null;
    this.child = null;
    /** 子进程是否已经退出（exit/error 已到）：关闭时不再按 pid 发信号，避免 Windows pid 复用误杀。 */
    this.childExited = false;
    this.stdoutBuf = "";
    /** @type {string[]} */
    this.stderrTail = [];
    this.closed = false;
    /** 上次发出 usage 的时间戳，null 表示本回复内还没发过（节流状态挂在实例上）。 */
    this.lastUsageAt = null;
    /**
     * 顺序三元组的会话内计数：**user** 的 `message_start` 推进 turnIndex（口径 = 历史/attach 的「一条 user 一轮」），
     * assistant 的 `message_start` 推进 messageIndex。
     * 不能用 `turn_start` 推进：pi 的 turn_start 每个 assistant 循环都发一次（带工具的一轮会发多次），
     * 会让 live key（L<turn>:<msg>）与 `/history` 对不上，回放时旧消息被当成新消息追加到末尾。
     * 三元组的唯一用途是让客户端按「块在 message 里的位置」排序，而不是按到达顺序。
     */
    this.turnIndex = 0;
    this.messageIndex = 0;
    /** toolCallId -> 声明它的 assistant 块位置 {turnIndex, messageIndex, blockIndex}（tool_execution_* 靠它归位）。 */
    this.toolBlocks = new Map();
    /** 已带 entryId 发过的 user 条目 id（落盘尾窗解析时排除旧条目，同文本重发不误认）。 */
    this.seenUserEntryIds = new Set();
    /** 等待解析 entryId 的 user_message（null = 无挂起）；期间后续 pi 事件进 heldRecs 保序。 */
    this.pendingUserMessage = null;
    this.heldRecs = [];
    /** 落盘解析超时 / 重试间隔（构造可覆盖，仅供测试缩短等待）。 */
    this.userEntryIdTimeoutMs = Number.isFinite(opts.userEntryIdTimeoutMs) ? opts.userEntryIdTimeoutMs : USER_ENTRY_ID_TIMEOUT_MS;
    this.userEntryIdRetryMs = Number.isFinite(opts.userEntryIdRetryMs) ? opts.userEntryIdRetryMs : USER_ENTRY_ID_RETRY_MS;
    /** readiness 是否已完成（get_state 返回）。 */
    this.ready = false;
    /** @type {Promise<boolean>|null} */
    this.readiness = null;
    this.state = { status: "starting", isStreaming: false, isCompacting: false, sessionFile: null, sessionName: this.name, model: null, messageCount: 0 };
    this.onClose = null;
    /**
     * 队列帧保持/合并钩子（server 的 queue-shadow 注入，DESIGN §4.4）：
     * 返回 `null` = 扣住本帧（由队列操作结束时统一 emit 一帧权威 queue）；返回对象 = 用返回值替换事件。
     */
    this.queueFrameHook = null;
    /**
     * user_message 到达钩子（server 的 queue-shadow 注入）：排队项已投递时对账移除影子并发布权威 queue 帧
     * （pi 的 queue_update 与 message_start 可能不同步/漏发）。
     */
    this.queueUserMessageHook = null;
    /**
     * 全局帧钩子（server 注入）：`session_renamed` 走 `broadcastGlobalEvent`（全局流 + `newSessionClients`
     * 会话流兼容），不进本会话 ring/seq；没有钩子（单测/CLI）时退回普通 `emit()`。
     */
    this.globalFrameHook = null;
  }

  /**
   * 写保护检查（唯一真源 = `pi-session-integrity` 的 owner 指针）：活主人（`mode:"owner"`）不是本进程、
   * 也不是本会话的 pi 子进程 ⇒ `409 session_locked`。hub **不持锁、不抢锁、不释放**。
   * `mode:"viewer"`（只是打开着）不冲突：写就是 auto-upgrade（spawn 后子进程自己抢指针）。
   * 判据只有一份：`ownerConflict` → `livePlan()`，与 `registry.open` 的 attach/viewer 判定同源。
   */
  #assertOwnerFree() {
    const conflict = ownerConflict(this.sessionFile, { childPid: this.child?.pid ?? null });
    if (!conflict) return;
    const err = new Error(
      `session ${this.id} 正被另一个 pi 进程写（pid ${conflict.owner.pid}, ${conflict.reason}）；关掉那边或 /clone`,
    );
    err.statusCode = 409;
    err.code = "session_locked";
    throw err;
  }

  /**
   * 创建并启动会话级 sudo bridge（spawn 前）。
   * `PI_HUB_SUDO_BRIDGE=off` / Windows / 不支持 / listen 失败一律返回 null，由 liveSessionEnv 走 gate 降级，
   * 不阻止会话启动。
   */
  async #startBridge() {
    if (String(process.env.PI_HUB_SUDO_BRIDGE ?? "").trim().toLowerCase() === "off") return null;
    let candidate = null;
    try {
      candidate = new BridgeServer({
        // token 启动时随机且不随 rekey 变化（不用可变的 session.id）。
        token: randomBytes(16).toString("hex"),
        sessionId: this.id,
        getActiveTools: () => this.activeTools,
        // bridge 请求/结算转发为 SSE 事件（字段严格按契约，绝不含密码）。
        onRequest: (req) => this.#emitBridgeRequest(req),
        onResolved: (res) => this.#emitBridgeResolved(res),
        log: (...args) => this.log("bridge", ...args),
      });
      if (!candidate.supported) {
        candidate.close();
        return null;
      }
      await candidate.listen();
      this.log("bridge listening", this.id);
      return candidate;
    } catch (err) {
      this.log("bridge unavailable", this.id, err?.code ?? err?.message ?? "error");
      try {
        candidate?.close();
      } catch {
        // ignore
      }
      return null;
    }
  }

  async start() {
    // spawn 前先问一次指针：桌面 TUI 正开着这份会话时提前 409，而不是起一个写者去写坏文件。
    this.#assertOwnerFree();
    // sudo bridge 必须在 spawn 前就绪，子进程 `session_start` 才看得到 4 个 env（§1.1 评估时机）。
    this.bridge = await this.#startBridge();
    // per-session 扩展请求（additive）：只在本次 spawn 生效；spawn 前重新取一次计划并回显实际值。
    const extensionPlanNow = extensionPlan({ session: this.extensionsRequested });
    this.extensionsPlan = { mode: extensionPlanNow.mode, hubExtensions: extensionPlanNow.hubExtensions };
    const args = piArgs({ sessionId: this.id, name: this.name, model: this.model, extensions: this.extensionsRequested });
    // Windows 上 pi 是 npm 的 pi.cmd（spawn 不能直接执行 .cmd），交给 pi-spawn 决定走不走 cmd.exe。
    const spec = piSpawnSpec(PI_BIN, args);
    this.log("spawn", spec.file, [...spec.args].join(" "), "cwd=", this.cwd);
    this.child = spawn(spec.file, spec.args, {
      ...spec.options,
      ...processGroupSpawnOptions(),
      cwd: this.cwd,
      // 谁在写这份会话由子进程里的 `pi-session-integrity` 插件自己认领（owner 指针），hub 不代认领。
      // `PI_HUB=1` 让 pi/扩展能识别「这是 hub 代管」；开机拉起时另有 `PI_HUB_BOOT=1`（见 liveSessionEnv）。
      env: liveSessionEnv(
        {
          boot: this.boot,
          token: this.hubToken,
          url: this.hubUrl,
          bridge: this.bridge
            ? { active: true, socketPath: this.bridge.path, token: this.bridge.token }
            : { active: false },
        },
        process.env,
      ),
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (PROCESS_GROUPS && Number.isInteger(this.child.pid)) activeProcessGroups.add(this.child.pid);

    this.child.on("error", (err) => {
      this.childExited = true;
      this.emit({ type: "error", message: `spawn failed: ${err.message}` });
      this.#shutdown("spawn_error");
    });
    this.child.on("exit", (code, signal) => {
      this.childExited = true;
      this.log("exit", this.id, code, signal);
      this.#shutdown(`exit:${code ?? signal}`);
    });
    this.child.stderr.on("data", (buf) => {
      for (const raw of buf.toString().split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
        this.log("pi.stderr", line.slice(0, 400));
      }
    });
    this.child.stdout.on("data", (chunk) => this.onStdout(chunk));
    // 子进程早退后往 stdin 写会 EPIPE：没有 error 监听时那是未捕获异常，会把 hub 一起带走。
    // 真正的「只回 5xx」由 #write 的 writable 检查负责，这里只负责不让事件逃出去。
    this.child.stdin.on("error", (err) => this.log("pi.stdin error", this.id, err.message));

    let state = null;
    try {
      state = await this.command("get_state");
    } catch (err) {
      const detail = this.stderrTail.slice(-3).join(" | ");
      this.#shutdown("start_failed");
      const failure = new Error(`pi failed to start: ${err.message}${detail ? ` — ${detail}` : ""}`);
      failure.statusCode = 400;
      throw failure;
    }
    this.sessionFile = resolveSessionFile(this.cwd, state.sessionFile ?? this.sessionFile);
    // 续会话：pi 不会重放首条用户消息，从会话文件头部补一份（列表标题用，只读不写）。
    this.adoptFirstUserText();
    // 顺序三元组计数按活动路径种入（dispatch-r12 U6）：否则每次 spawn 从 0 起，
    // 续会话/换叶后的 live key（L<turn>:<msg>）与 `/history` 的 key 撞号或整体错位。
    this.adoptCounters();
    this.state = {
      ...this.state,
      status: "idle",
      sessionFile: resolveSessionFile(this.cwd, state.sessionFile ?? null),
      sessionName: state.sessionName ?? this.name,
      model: state.model ?? null,
      messageCount: state.messageCount ?? 0,
      isStreaming: Boolean(state.isStreaming),
    };
    this.name = this.state.sessionName;
    this.ready = true;
    this.emit({ type: "ready", session: this.snapshot() });
    return this;
  }

  /**
   * 吃一段 stdout（按行拆 JSON + 交给 #route）。
   * 公开只为可测：单测用假 child 直接喂 RPC 行（test/events-passthrough.mjs），不必真的 spawn pi。
   */
  onStdout(chunk) {
    this.stdoutBuf += chunk.toString("utf8");
    let idx;
    while ((idx = this.stdoutBuf.indexOf("\n")) >= 0) {
      const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, "");
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        this.log("bad json line", line.slice(0, 200));
        continue;
      }
      this.#route(rec);
    }
    if (this.stdoutBuf.length > 8 * 1024 * 1024) {
      this.stdoutBuf = "";
      this.emit({ type: "error", message: "stdout buffer overflow, dropped" });
    }
  }

  #route(rec) {
    this.touch();
    if (rec.type === "response") {
      const key = rec.id;
      const waiter = key ? this.pending.get(key) : null;
      if (!waiter) return;
      this.pending.delete(key);
      clearTimeout(waiter.timer);
      if (rec.success === false) {
        const err = new Error(rec.error ?? `${rec.command} failed`);
        err.command = rec.command;
        waiter.reject(err);
      } else {
        waiter.resolve(rec.data ?? null);
      }
      return;
    }
    // user_message 等 entryId 落盘期间，后续 pi 事件（assistant_start/text_delta/...）先保序压住，
    // 由 #releaseUserMessage 在发出 user_message 之后按原顺序重新 #route（保证先 user 再 assistant）；
    // response 帧永不压住（否则 get_entries/命令响应会与等待互相死锁）。
    if (this.pendingUserMessage) {
      this.heldRecs.push(rec);
      return;
    }
    if (rec.type === "extension_ui_request") {
      this.#handleUiRequest(rec);
      return;
    }
    const out = normalizeEvent(rec, {
      lastUsageAt: this.lastUsageAt,
      now: Date.now(),
      turnIndex: this.turnIndex,
      messageIndex: this.messageIndex,
      toolBlocks: this.toolBlocks,
    });
    if (out.unknown) noteUnknownEvent(out.unknown);
    // 计数推进与 toolCall→块位置都是实例状态（normalizeEvent 保持纯函数）。
    if (out.turnIndex != null) this.turnIndex = out.turnIndex;
    if (out.messageIndex != null) this.messageIndex = out.messageIndex;
    for (const b of out.blocks ?? []) {
      if (b.type === "toolCall" && b.id) this.toolBlocks.set(b.id, { turnIndex: b.turnIndex, messageIndex: b.messageIndex, blockIndex: b.index });
    }
    if (out.status !== undefined) this.state.status = out.status;
    if (out.streaming !== undefined) this.state.isStreaming = out.streaming;
    if (out.compacting !== undefined) this.state.isCompacting = out.compacting;
    if (out.emit) {
      if (out.emit.type === "user_message") {
        // 对外 user_message 只在 message_end(user) 发出：先解析 pi 落盘的正式 entryId（短重试/缓冲），
        // 超时降级为无 entryId 旧行为；同一条 user 只发一次（message_start 不再发）。
        this.#holdUserMessage(out.emit, rec);
      } else {
        // normalizeEvent 是纯函数，改名这类实例副作用只能在这里落地。
        if (out.emit.type === "session_renamed") {
          this.name = out.emit.name ?? null;
          this.state.sessionName = this.name;
        }
        this.#trackTools(out.emit);
        this.emit(out.emit);
      }
    }
    if (out.usageAt != null) this.lastUsageAt = out.usageAt;
    if (out.usageEmit) this.emit(out.usageEmit);
  }

  /**
   * user_message 挂起：压住后续事件，短重试解析 pi 落盘的正式 user entryId，解析到（或超时/无文件）
   * 再释放。#releaseUserMessage 负责唯一一次 emit（queueUserMessageHook 也只在发出点触发）。
   * @param {object} emit normalizeEvent 产出的 user_message（无 entryId）
   * @param {any} rec 原始 pi 事件（取 message.timestamp 做匹配）
   */
  #holdUserMessage(emit, rec) {
    // 重入/异常防线：上一个 hold 还挂着时先释放冲刷（emit 旧 user_message 并按序重路由其 heldRecs），
    // 绝不能直接清空 `heldRecs`，否则旧 hold 期间缓冲的 rec（可能含 queue_update）会被丢掉。
    while (this.pendingUserMessage) this.#releaseUserMessage(this.pendingUserMessage, null);
    const pending = {
      emit,
      tsMs: Number.isFinite(rec?.message?.timestamp) ? rec.message.timestamp : null,
      startedAt: Date.now(),
      timer: null,
    };
    this.pendingUserMessage = pending;
    this.#tryResolveUserMessage(pending);
  }

  #tryResolveUserMessage(pending) {
    if (this.pendingUserMessage !== pending) return;
    let entryId = null;
    if (this.sessionFile) {
      entryId = findUserMessageEntryId(this.sessionFile, {
        text: pending.emit.text,
        timestamp: pending.tsMs,
        excludeIds: this.seenUserEntryIds,
      });
    }
    const elapsed = Date.now() - pending.startedAt;
    if (entryId || !this.sessionFile || elapsed >= this.userEntryIdTimeoutMs) {
      this.#releaseUserMessage(pending, entryId);
      return;
    }
    const delay = Math.max(1, Math.min(this.userEntryIdRetryMs, this.userEntryIdTimeoutMs - elapsed));
    pending.timer = setTimeout(() => {
      pending.timer = null;
      this.#tryResolveUserMessage(pending);
    }, delay);
    pending.timer.unref?.();
  }

  #releaseUserMessage(pending, entryId) {
    if (this.pendingUserMessage !== pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingUserMessage = null;
    const held = this.heldRecs;
    this.heldRecs = [];
    const event = entryId ? { ...pending.emit, entryId } : pending.emit;
    if (entryId) this.seenUserEntryIds.add(entryId);
    if (typeof this.queueUserMessageHook === "function") {
      try {
        this.queueUserMessageHook(event);
      } catch (err) {
        this.log("queue user_message hook error", err?.message ?? String(err));
      }
    }
    this.emit(event);
    for (const rec of held) this.#route(rec);
  }

  /**
   * 扩展 UI 子协议：对话框（select/confirm/input/editor）转发给客户端并等回答；
   * 其余（notify/setStatus/setWidget/...）是 fire-and-forget，只当事件转发。
   * 不再一律回 cancelled —— 那会让带确认的扩展在手机上等于「全部默认拒绝」。
   */
  #handleUiRequest(rec) {
    const { event, dialog, ttlMs } = uiRequestEvent(rec);
    if (!dialog) {
      this.emit(event);
      return;
    }
    const timer = setTimeout(() => {
      this.uiPending.delete(rec.id);
      // 超时 fail-closed 二次兜底：扩展自带 timeout 时 pi 宿主会先按 timeout 返回默认值（confirm=false）；
      // 没带 timeout / 宿主没兜住时由 hub 主动回 cancelled（confirm→false，select/input/editor→undefined），
      // 不把对话框永久挂在 pi 里。pi 侧 pending 已解决时这条响应会被忽略（幂等）。
      try {
        this.#write({ type: "extension_ui_response", id: rec.id, cancelled: true });
        this.log("ui request expired → cancelled", rec.id, rec.method);
      } catch (err) {
        this.log("ui request expired (cancel write failed)", rec.id, rec.method, err?.message ?? String(err));
      }
    }, ttlMs);
    timer.unref?.();
    this.uiPending.set(rec.id, { method: rec.method, at: Date.now(), timer });
    this.emit(event);
  }

  /** 客户端回答一个 ui_request。返回 true；未知/过期 id 抛 409 语义的错误。 */
  answerUi(uiId, payload = {}) {
    const entry = this.uiPending.get(uiId);
    if (!entry) {
      const err = new Error(`unknown or expired ui request: ${uiId}`);
      err.statusCode = 409;
      err.code = "unknown_ui_request";
      throw err;
    }
    clearTimeout(entry.timer);
    this.uiPending.delete(uiId);
    /** @type {Record<string, unknown>} */
    const res = { type: "extension_ui_response", id: uiId };
    if (payload.cancelled === true) res.cancelled = true;
    else {
      if (payload.value !== undefined) res.value = payload.value;
      if (payload.confirmed !== undefined) res.confirmed = Boolean(payload.confirmed);
    }
    this.#write(res);
    return true;
  }

  /** 回答一个 sudo bridge 请求（Lane 2 端点调用）；无 bridge 或未知 reqId 抛 `unknown_bridge_request`。 */
  answerBridge(reqId, payload = {}) {
    if (!this.bridge) {
      const err = new Error(`unknown or expired bridge request: ${reqId}`);
      err.code = BRIDGE_UNKNOWN_REQUEST_CODE;
      err.statusCode = 409;
      throw err;
    }
    return this.bridge.answer(reqId, payload);
  }

  /** 让一个挂起的 bridge 请求 fail-closed（如传输门拒收密码）；无 bridge/未知 reqId 返回 false。 */
  failBridge(reqId, opts = {}) {
    if (!this.bridge) return false;
    return this.bridge.fail(reqId, opts);
  }

  /** `bridge_request` SSE 事件：字段严格按契约，绝不含密码/秘密。 */
  #emitBridgeRequest(req) {
    this.emit({
      type: "bridge_request",
      reqId: req.reqId,
      kind: req.kind,
      command: req.command,
      reason: req.reason,
      timeout: Number.isFinite(req.timeout) ? req.timeout : null,
      toolCallId: typeof req.toolCallId === "string" && req.toolCallId ? req.toolCallId : null,
    });
  }

  /** `bridge_resolved` SSE 事件：outcome 映射到契约枚举，不含任何秘密。 */
  #emitBridgeResolved(res) {
    this.emit({ type: "bridge_resolved", reqId: res.reqId, outcome: bridgeResolvedOutcome(res) });
  }

  #trackTools(ev) {
    if (ev.type === "tool_start") {
      this.activeTools.set(ev.id, {
        name: ev.name,
        args: ev.args ?? null,
        startedAt: Date.now(),
        preview: null,
        turnIndex: ev.turnIndex ?? null,
        messageIndex: ev.messageIndex ?? null,
        blockIndex: ev.blockIndex ?? null,
      });
      return;
    }
    if (ev.type === "tool_progress") {
      const tool = this.activeTools.get(ev.id);
      if (tool) tool.preview = ev.preview ?? null;
      return;
    }
    if (ev.type === "tool_end") this.activeTools.delete(ev.id);
  }

  /**
   * 重连补状态：仍在跑的工具 → 合成 tool_start / tool_progress（带 replay:true、elapsedMs）。
   * 这些帧**不进环形缓冲、不占 seq**，只发给新订阅者，避免污染 since 回放。
   */
  activeToolEvents() {
    const out = [];
    for (const [id, tool] of this.activeTools) {
      const elapsedMs = Date.now() - tool.startedAt;
      // 三元组只在知道时带上（老会话/合成帧没有就不编）。
      const where = tool.turnIndex != null ? { turnIndex: tool.turnIndex, messageIndex: tool.messageIndex, blockIndex: tool.blockIndex } : {};
      out.push({ type: "tool_start", id, name: tool.name, args: tool.args, replay: true, elapsedMs, ...where });
      if (tool.preview) out.push({ type: "tool_progress", id, name: tool.name, args: tool.args, preview: tool.preview, replay: true, elapsedMs, ...where });
    }
    return out;
  }

  #write(rec) {
    if (!this.child || this.closed) throw new Error("session closed");
    const stdin = this.child.stdin;
    // spawn 失败（ENOENT / 坏 PI_HUB_PI_BIN）或子进程早退时 stdin 已不可写：
    // 裸 write 只会得到 EPIPE，而 stdin 上没有 error 监听就是未捕获异常 ⇒ 带走整个 hub。
    // 这里改成「只让这一次请求失败」，由上层回 5xx。
    if (!stdin || stdin.destroyed || !stdin.writable) {
      const err = new Error(`pi stdin is not writable (${this.id})`);
      err.statusCode = 503;
      err.code = "pi_stdin_closed";
      throw err;
    }
    try {
      stdin.write(`${JSON.stringify(rec)}\n`);
    } catch (error) {
      const err = new Error(`pi stdin write failed (${this.id}): ${error.message}`);
      err.statusCode = 503;
      err.code = "pi_stdin_closed";
      throw err;
    }
  }

  /** 发命令并等对应 response（写会话的命令先做一次 owner 冲突检查，活着的主人 ⇒ 409 session_locked）。 */
  command(type, payload = {}, { timeoutMs = CMD_TIMEOUT_MS } = {}) {
    if (!READ_ONLY_COMMANDS.has(type)) this.#assertOwnerFree();
    const id = `c${++this.cmdSeq}`;
    this.#write({ id, type, ...payload });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${type}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  send(type, payload = {}) {
    this.#write({ type, ...payload });
  }

  /**
   * 记录首条用户消息文本（prompt / follow-up 的入参文本）。
   * 只认第一条：会话列表的标题是「这个会话第一句话在说什么」，后续消息不覆盖。
   * @param {string} text
   * @returns {boolean} 是否真的写入了（空文本 / 已有首条 → false）
   */
  noteUserText(text) {
    if (this.firstUserText) return false;
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) return false;
    this.firstUserText = trimmed.slice(0, PREVIEW_MAX);
    return true;
  }

  /**
   * 续会话时从会话文件补 `firstUserText`（首条用户消息）。只读头部，不 spawn、不写文件。
   * @returns {boolean} 是否真的写入了（已有首条 / 不知道文件 / 文件里还没有用户消息 → false）
   */
  adoptFirstUserText() {
    if (this.firstUserText || !this.sessionFile) return false;
    const preview = readFilePreview(this.sessionFile);
    if (!preview) return false;
    this.firstUserText = preview;
    return true;
  }

  /**
   * 按活动路径种入顺序三元组计数（`turnIndex`/`messageIndex`）：spawn/resume 时数会话文件的活动路径
   * （`readHistory` 已按树活动路径取好；与 `/history` 的 `messagesFromRecords` 同一把尺 `countersFromMessages`）。
   * 新会话 / 文件还没落盘 / 空文件 ⇒ 计数保持 0。
   * @param {string|null} [file]
   * @returns {boolean} 是否真读到了活动路径（false = 计数未动）
   */
  adoptCounters(file = this.sessionFile) {
    if (!file) return false;
    const messages = readHistory(file);
    if (!messages.length) return false;
    const counters = countersFromMessages(messages);
    this.turnIndex = counters.turnIndex;
    this.messageIndex = counters.messageIndex;
    return true;
  }

  /**
   * 换叶（`/tree` 回滚）后让环形回放窗口失效（dispatch-r12 U6）：换叶只改 pi 内存 leaf、不 emit 事件，
   * 换叶前旧分支的事件已堆在 ring 里 —— 页面刷新/重连（`since=0`）整段回放 = 旧分支消息重新出现在底部。
   * 这里丢掉旧窗口（换叶前的帧永不再回放），并按调用方给的活动路径读数重算顺序三元组计数；
   * `seq` 不重置（客户端游标/去重语义不变；空窗口下 `since=0` 回放为空，游标落后于空窗口时走既有 gap 帧）。
   * 不新增 SSE 帧类型：新事件类型需先在 `pi-hub-protocol` 的 events 声明（协议门），不在本次范围内。
   * @param {{turnIndex?:number, messageIndex?:number}} [counters] 活动路径重算后的计数（缺就不改）
   */
  resetRing({ turnIndex, messageIndex } = {}) {
    this.ring = [];
    if (Number.isFinite(turnIndex)) this.turnIndex = turnIndex;
    if (Number.isFinite(messageIndex)) this.messageIndex = messageIndex;
  }

  touch() {
    this.lastActivity = Date.now();
  }

  /** 会话扩展口径回显（POST 响应与 snapshot 共用；attach 见 `AttachedSession.extensionsSnapshot`）。 */
  extensionsSnapshot() {
    return {
      requested: this.extensionsRequested,
      mode: this.extensionsPlan.mode,
      hubExtensions: this.extensionsPlan.hubExtensions,
      controllable: true,
    };
  }

  snapshot() {
    return {
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      // 列表标题的实时来源（未落盘/刚建会话拿不到文件 preview 时用）。
      firstUserText: this.firstUserText,
      model: this.state.model,
      status: this.state.status,
      ready: this.ready,
      isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting,
      sessionFile: this.state.sessionFile,
      pid: this.child?.pid ?? null,
      startedAt: new Date(this.startedAt).toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
      // 只增字段：该会话实际生效的扩展口径（per-session `extensions` 请求 + env 默认）。
      extensions: this.extensionsSnapshot(),
    };
  }

  emit(event) {
    // 队列帧先过钩子（server 注入）：hold 期间扣住中间帧，自由态对账后发权威帧（含 items/version）。
    if (event && event.type === "queue" && typeof this.queueFrameHook === "function") {
      const out = this.queueFrameHook(event);
      if (out === null || out === undefined) return null;
      event = out;
    }
    // 改名走全局广播（client-audit 04 E2）：server 注入的钩子把它投到会话流 + 全局流（data: 帧无 id）；
    // 钩子返回 true 表示已投递，不再写进会话 ring/seq（会话流老客户端仍经 newSessionClients 收到）。
    if (event && event.type === "session_renamed" && typeof this.globalFrameHook === "function") {
      if (this.globalFrameHook({ ...event })) return null;
    }
    if (event && CONTENT_EVENT_TYPES.has(event.type)) this.lastContentAt = Date.now();
    const ev = { seq: ++this.seq, ...event };
    this.ring.push(ev);
    if (this.ring.length > RING_MAX) this.ring.splice(0, this.ring.length - RING_MAX);
    for (const sub of this.subscribers) {
      try {
        sub(ev);
      } catch (err) {
        this.log("subscriber error", err.message);
      }
    }
    return ev;
  }

  /** @param {(ev:any)=>void} fn @param {number} [since] @returns {()=>void} */
  subscribe(fn, since = 0) {
    for (const ev of this.ring) if (ev.seq > since) fn(ev);
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  /**
   * 回放窗口（`/events` 的 gap 判定口径，契约 `connection.stream.replay`）：
   * `oldestSeq` = 环形缓冲里还能回放的第一帧，缓冲空时 = `latestSeq + 1`；
   * `latestSeq` = 最后发出的 seq。客户端游标早于 `oldestSeq` 或超前 `latestSeq` ⇒ 中间那段已经不可回放。
   * @returns {{oldestSeq:number, latestSeq:number, epoch:string}}
   */
  replayWindow() {
    return {
      oldestSeq: this.ring.length ? this.ring[0].seq : this.seq + 1,
      latestSeq: this.seq,
      epoch: this.epoch,
    };
  }

  /** fork/clone 后把进程改挂到新会话（保留同一子进程与事件流）。 */
  rekey({ id, sessionFile, name, cwd, model }) {
    const oldId = this.id;
    this.id = id;
    // fork/clone 之后 pi 报的**还是它自己 cwd 下的相对路径**：同样按（新的）cwd 归一。
    this.sessionFile = resolveSessionFile(cwd ?? this.cwd, sessionFile) ?? this.sessionFile;
    this.name = name ?? this.name;
    this.cwd = cwd ?? this.cwd;
    this.state.sessionFile = this.sessionFile;
    this.state.sessionName = this.name;
    if (model) this.state.model = model;
    return oldId;
  }

  stop(reason = "stop", opts = {}) {
    this.#shutdown(reason, opts);
  }

  #shutdown(reason, { force = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    // sudo bridge：先关 socket/拒绝 pending（子进程侧收到 error 帧而不是 transport 错误），再回收子进程树。
    if (this.bridge) {
      try {
        this.bridge.close();
      } catch {
        // bridge.close 幂等；失败不阻塞会话关闭
      }
    }
    // 子进程没了，窄令牌立即失效（会话重新 open 时会 mint 新的）
    revokeSessionToken(this.id);
    this.state.status = "closed";
    try {
      const pid = this.child?.pid;
      // Windows：子进程已经自己退了就不要再按 pid 发信号（pid 复用会误杀无关进程）。
      // POSIX：即使直接子进程已退出，后代仍可能是组长 pid 的组员（ppid=1），必须补杀整组，
      // 否则 gradle daemon / headless 浏览器这类工具子进程会一直留在 hub service cgroup。
      const shouldReap = Boolean(this.child) && (!this.childExited || PROCESS_GROUPS);
      if (shouldReap) {
        killChildTree(this.child, { force });
        if (force) {
          if (PROCESS_GROUPS && Number.isInteger(pid)) activeProcessGroups.delete(pid);
        } else {
          setTimeout(() => {
            killChildTree(this.child, { force: true });
            if (PROCESS_GROUPS && Number.isInteger(pid)) activeProcessGroups.delete(pid);
          }, 3000).unref();
        }
      } else if (PROCESS_GROUPS && Number.isInteger(pid)) {
        activeProcessGroups.delete(pid);
      }
    } catch {
      // ignore
    }
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`session closed: ${reason}`));
    }
    this.pending.clear();
    for (const [, entry] of this.uiPending) clearTimeout(entry.timer);
    this.uiPending.clear();
    this.activeTools.clear();
    // 子进程退出/断流时挂起的 user_message 不能丢：立即按无 entryId（或已解析到的）降级释放并冲刷后续缓冲。
    if (this.pendingUserMessage) this.#releaseUserMessage(this.pendingUserMessage, null);
    this.emit({ type: "closed", reason });
    this.onClose?.(reason);
  }
}

/**
 * 把一条 pi RPC 事件规整成 hub 事件 + 状态增量。纯函数：不碰 session 实例，
 * 所以 usage 节流状态由调用方以参数传入（`ctx.lastUsageAt`），发出决定回传（`usageAt`）。
 *
 * @param {any} ev pi RPC 事件记录（`type` 为事件名）
 * @param {{lastUsageAt?: number|null, now?: number, turnIndex?: number, messageIndex?: number,
 *          toolBlocks?: Map<string, {turnIndex: number, messageIndex: number, blockIndex: number}>}} [ctx]
 *   `lastUsageAt`/`now` 是 usage 节流上下文；`turnIndex`/`messageIndex` 是调用方的顺序计数；
 *   `toolBlocks` 是「toolCallId → 声明它的块位置」表（`tool_execution_*` 不带 contentIndex，靠它归位）。
 * @returns {{emit: object|null, status?: string, streaming?: boolean, compacting?: boolean,
 *            usageEmit?: object|null, usageAt?: number|null, turnIndex?: number, messageIndex?: number, blocks?: any[]}}
 *   `emit` 是主事件（null = 不对外发）；`status`/`streaming`/`compacting` 是状态增量；
 *   `usageEmit`/`usageAt` 是需要额外发出的 usage 事件与更新后的节流时间戳；
 *   `turnIndex`/`messageIndex` 是推进后的计数（调用方落地）；`blocks` 是本条 message 的保序块。
 */
export function normalizeEvent(ev, ctx = {}) {
  if (!ev || typeof ev !== "object") return { emit: null };
  const turnIndex = Number.isFinite(ctx.turnIndex) ? ctx.turnIndex : 0;
  const messageIndex = Number.isFinite(ctx.messageIndex) ? ctx.messageIndex : 0;
  switch (ev.type) {
    case "agent_start":
      return { emit: { type: "status", status: "running" }, status: "running", streaming: true };
    case "turn_start":
      // 只表达「开始思考/回答」的状态；turnIndex 由 user message_start 推进（见上）。
      return { emit: { type: "status", status: "thinking" }, status: "thinking" };
    case "message_start": {
      const m = ev.message;
      if (m?.role === "user") {
        // 只推进 turnIndex（一条 user 一轮）；对外 user_message 移到 message_end(user) 时发出，
        // 以便 LiveSession 先解析 pi 落盘的正式 entryId（同一条 user 只发一次）。
        return { emit: null, turnIndex: turnIndex + 1 };
      }
      if (m?.role === "assistant") {
        const nextMessage = messageIndex + 1;
        // blockIndex=null：这是整条 message 的起点，不是某一块。
        return {
          emit: { type: "assistant_start", ts: tsIso(m), turnIndex, messageIndex: nextMessage, blockIndex: null },
          messageIndex: nextMessage,
        };
      }
      return { emit: null };
    }
    case "message_update":
      return normalizeMessageUpdate(ev, ctx);
    case "message_end": {
      const m = ev.message;
      if (!m) return { emit: null };
      if (m.role === "user") {
        const emit = { type: "user_message", text: extractText(m), ts: tsIso(m) };
        // additive：附件（`[附件]` 尾注 + 内联 image 块材料化）只在非空时挂上，纯文本事件形状不变。
        const attachments = attachmentsOf(m);
        if (attachments.length) emit.attachments = attachments;
        return { emit };
      }
      if (m.role !== "assistant") return { emit: null };
      const emit = {
        type: "assistant_message",
        text: extractText(m),
        thinking: extractThinking(m),
        ts: tsIso(m),
        stopReason: m.stopReason,
        errorMessage: m.errorMessage ?? null,
        usage: m.usage ?? null,
        model: m.model ?? null,
        provider: m.provider ?? null,
        durationMs: m.durationMs ?? null,
        turnIndex,
        messageIndex,
        blockIndex: null,
      };
      // message_end 强制发最后一次 usage，不受节流影响。
      // blocks 用与 history 相同的投影函数：调用方据此登记「toolCallId → 声明它的块位置」，
      // 客户端两条来源（live / history）因此排出一致的顺序。
      return { emit, blocks: projectMessageBlocks(m, { turnIndex, messageIndex }), ...usageUpdate(m.usage, ctx, true) };
    }
    case "tool_execution_start":
      return { emit: toolEvent("tool_start", ev, { turnIndex, messageIndex }, ctx) };
    case "tool_execution_update":
      return { emit: toolEvent("tool_progress", ev, { turnIndex, messageIndex }, ctx, { preview: previewText(ev.partialResult) }) };
    case "tool_execution_end":
      return {
        emit: toolEvent("tool_end", ev, { turnIndex, messageIndex }, ctx, {
          isError: Boolean(ev.isError),
          durationMs: ev.durationMs,
          preview: previewText(ev.result),
        }),
      };
    case "turn_end":
      // durationMs 只增字段（WEB-AUDIT P0-1）：网页「本轮速率」需要它，老客户端忽略即可
      return { emit: { type: "turn_end", usage: ev.message?.usage ?? null, durationMs: ev.message?.durationMs ?? null } };
    case "agent_end":
      return { emit: { type: "agent_end", willRetry: Boolean(ev.willRetry) } };
    case "agent_settled":
      return { emit: { type: "settled", aborted: Boolean(ev.aborted), status: "idle" }, status: "idle", streaming: false };
    case "compaction_start":
      return { emit: { type: "status", status: "compacting", reason: ev.reason }, compacting: true };
    case "compaction_end":
      return {
        emit: {
          type: "compaction_end",
          aborted: Boolean(ev.aborted),
          tokensBefore: ev.result?.tokensBefore ?? null,
          estimatedTokensAfter: ev.result?.estimatedTokensAfter ?? null,
          firstKeptEntryId: ev.result?.firstKeptEntryId ?? null,
          willRetry: Boolean(ev.willRetry),
          errorMessage: ev.errorMessage ?? null,
        },
        compacting: false,
      };
    case "auto_retry_start":
      return {
        emit: { type: "retry", attempt: ev.attempt, maxAttempts: ev.maxAttempts, delayMs: ev.delayMs, error: ev.errorMessage },
      };
    case "auto_retry_end":
      return { emit: { type: "retry_end", success: Boolean(ev.success), error: ev.finalError ?? null } };
    case "summarization_retry_scheduled":
      return { emit: summarizeRetry("scheduled", ev) };
    case "summarization_retry_attempt_start":
      return { emit: summarizeRetry("attempt_start", ev) };
    case "summarization_retry_finished":
      return { emit: summarizeRetry("finished", ev) };
    case "entry_appended":
      return { emit: { type: "entry_appended", entry: entryForWire(ev.entry) } };
    case "extension_error":
      return {
        emit: { type: "extension_error", extensionPath: ev.extensionPath ?? null, event: ev.event ?? null, error: ev.error ?? null },
      };
    case "session_info_changed":
      return { emit: { type: "session_renamed", name: ev.name ?? null } };
    case "queue_update":
      return { emit: { type: "queue", steering: ev.steering ?? [], followUp: ev.followUp ?? [] } };
    case "thinking_level_changed":
      return { emit: { type: "thinking_level", level: ev.level } };
    default:
      // 不认识的事件类型：不静默丢弃，交回调用方计数（→ /v1/health.unknownEvents）。
      return { emit: null, unknown: ev.type ?? "(missing type)" };
  }
}

/**
 * 扩展 UI 请求 → hub 事件（纯函数，便于单测）。
 * 对话框方法（select/confirm/input/editor）要用户回答；其余是 fire-and-forget 通知。
 * @returns {{event:object, dialog:boolean, ttlMs:number}}
 */
export function uiRequestEvent(rec) {
  const dialog = UI_DIALOG_METHODS.has(rec.method);
  if (!dialog) {
    return {
      dialog: false,
      ttlMs: 0,
      event: {
        type: "ui_notify",
        uiId: rec.id,
        method: rec.method ?? null,
        // 按 pi 的真实字段名透传（notify→notifyType、setStatus→statusKey/statusText、
        // setWidget→widgetKey/widgetLines、setTitle→title、set_editor_text→text）
        title: rec.title ?? null,
        message: rec.message ?? null,
        level: rec.level ?? rec.notifyType ?? null,
        notifyType: rec.notifyType ?? null,
        statusKey: rec.statusKey ?? null,
        statusText: rec.statusText ?? null,
        widgetKey: rec.widgetKey ?? null,
        widgetLines: Array.isArray(rec.widgetLines) ? rec.widgetLines : null,
        widgetPlacement: rec.widgetPlacement ?? null,
        text: rec.text ?? null,
      },
    };
  }
  const ttlMs = Number.isFinite(rec.timeout) && rec.timeout > 0 ? rec.timeout + 5000 : UI_PENDING_TTL_MS;
  return {
    dialog: true,
    ttlMs,
    event: {
      type: "ui_request",
      uiId: rec.id,
      method: rec.method,
      title: rec.title ?? null,
      message: rec.message ?? null,
      options: Array.isArray(rec.options) ? rec.options : null,
      placeholder: rec.placeholder ?? null,
      // editor 的预填文本（漏了它手机会把原文本清空）
      prefill: typeof rec.prefill === "string" ? rec.prefill : null,
      timeout: Number.isFinite(rec.timeout) ? rec.timeout : null,
    },
  };
}

/**
 * `tool_execution_*` → 带块位置的帧。这些事件只有 `toolCallId`（没有 contentIndex），
 * 所以块位置从 `ctx.toolBlocks`（assistant `message_end` 登记）反查；查不到就退回当前 message、
 * `blockIndex=null`（客户端按「缺位置」走 unpaired 分支，不猜位置）。
 */
function toolEvent(type, ev, { turnIndex, messageIndex }, ctx, extra = {}) {
  const where = ctx.toolBlocks?.get(ev.toolCallId) ?? null;
  return {
    type,
    id: ev.toolCallId,
    name: ev.toolName,
    args: ev.args,
    ...extra,
    turnIndex: where?.turnIndex ?? turnIndex,
    messageIndex: where?.messageIndex ?? messageIndex,
    blockIndex: where?.blockIndex ?? null,
  };
}

/** message_update：内容块增量 + 顶层 usage（500ms 节流，text_end 强制发最后一次）。 */
function normalizeMessageUpdate(ev, ctx) {
  const e = ev.assistantMessageEvent;
  const turnIndex = Number.isFinite(ctx.turnIndex) ? ctx.turnIndex : 0;
  const messageIndex = Number.isFinite(ctx.messageIndex) ? ctx.messageIndex : 0;
  // pi 的增量/收尾事件都带 contentIndex（= content[] 下标 = blockIndex）；缺了就留 null，不编。
  const blockIndex = Number.isFinite(e?.contentIndex) ? e.contentIndex : null;
  const where = { turnIndex, messageIndex, blockIndex };
  let emit = null;
  if (e) {
    if (e.type === "text_delta") emit = { type: "text_delta", index: blockIndex, delta: e.delta, ...where };
    else if (e.type === "thinking_delta") emit = { type: "thinking_delta", index: blockIndex, delta: e.delta, ...where };
    else if (e.type === "text_end") emit = { type: "text_end", index: blockIndex, text: e.content, ...where };
    else if (e.type === "thinking_end") emit = { type: "thinking_end", index: blockIndex, text: e.content, ...where };
    else if (e.type === "toolcall_end" && e.toolCall) {
      emit = { type: "tool_call", id: e.toolCall.id, name: e.toolCall.name, args: e.toolCall.args, ...where };
    } else if (e.type === "error") {
      emit = { type: "error", message: e.error?.message ?? String(e.error ?? e.reason ?? "stream error") };
    }
  }
  const force = e?.type === "text_end";
  return { emit, ...usageUpdate(ev.usage, ctx, force) };
}

/** 节流决定：`force` 或距上次发出已 ≥ USAGE_THROTTLE_MS 才发。 */
function usageUpdate(usage, { lastUsageAt = null, now = Date.now() } = {}, force = false) {
  if (!usage) return {};
  if (!force && lastUsageAt != null && now - lastUsageAt < USAGE_THROTTLE_MS) return {};
  return { usageEmit: { type: "usage", usage }, usageAt: now };
}

function summarizeRetry(phase, ev) {
  return {
    type: "summarization_retry",
    phase,
    attempt: ev.attempt ?? null,
    maxAttempts: ev.maxAttempts ?? null,
    delayMs: ev.delayMs ?? null,
    error: ev.errorMessage ?? null,
    source: ev.source ?? null,
    reason: ev.reason ?? null,
  };
}

/** entry_appended：序列化超 8 KB 时只保留 {type,id,truncated:true}，避免 SSE 被大 entry 撑爆。 */
function entryForWire(entry) {
  if (!entry || typeof entry !== "object") return entry ?? null;
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(entry), "utf8");
  } catch {
    return { type: entry.type ?? null, id: entry.id ?? null, truncated: true };
  }
  if (size <= ENTRY_APPENDED_MAX_BYTES) return entry;
  return { type: entry.type ?? null, id: entry.id ?? null, truncated: true };
}

function extractText(m) {
  if (typeof m.content === "string") return m.content;
  return (m.content ?? [])
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function extractThinking(m) {
  if (!Array.isArray(m.content)) return "";
  return m.content
    .filter((b) => b?.type === "thinking")
    .map((b) => b.thinking)
    .join("\n");
}

function previewText(result) {
  const blocks = result?.content ?? [];
  const text = blocks
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join("\n");
  return text.slice(0, 2000);
}

function tsIso(m) {
  return m?.timestamp ? new Date(m.timestamp).toISOString() : new Date().toISOString();
}