/**
 * attach 模式会话：**手机只读跟随桌面那个写者**，hub 自己不 spawn `pi`。
 *
 * 为什么要有它（2026-12-07）：pi 不给会话文件加锁，桌面 TUI 与 hub 各起一个 `pi --mode rpc --session S`
 * 就是两个写者，各按自己加载时的 leaf 追加 ⇒ 文件长出两条支，最后落盘的一支成为可见主线。
 * 桌面上已有活主人（`pi-session-integrity` 的 owner 指针）时，hub 的正确姿势是**跟随**：
 *   - 读：tail 会话 `.jsonl` 做投影（`get_state` / `get_messages` / `get_session_stats` / `get_entries`）；
 *   - 写：把 prompt/steer/follow-up 投进主人的信箱（`pi-mailbox` 协议），接口返回 `202 attached`；
 *   - 其余写命令一律 `409 attached_read_only` —— 只读跟随不能假装能改别人的会话。
 *
 * 明确的边界（客户端/README 同一口径）：
 *   1. **没有 token 流**：attach 只到「完整消息」粒度，`assistant_message` 是落盘后的整条消息；
 *   2. **`user_message` 带 `source:"attach"`**：桌面 TUI / 插件队列（`【pi:auto:*】`）/ 信箱落盘的用户消息
 *      也走 SSE 回显（以前不发，网页端只能 F5 刷新历史才看见）。事件带来源标记，与「本机发送的乐观气泡」
 *      去重由**客户端**按「文本 + 120 s 窗口 + pending」做（见 `docs/archive/attach-echo-r1/PLAN.md` §3），
 *      不在服务端猜哪句是它自己发过的；
 *   3. 工具调用细节从 `.jsonl` 的 toolCall/toolResult 投影（没有 `tool_progress` 增量）；
 *   4. owner 掉线（指针消失/过期/心跳停）⇒ 自查到就 `stop("owner_gone")`，下一次写请求自然接管；
 *   5. **图片/文件只传地址**：信箱是纯文本协议，所以 base64 先落到 `UPLOAD_DIR`（`/v1/upload` 同一约定），
 *      正文里给 `[附件] <绝对路径>`；主人那边靠 read 工具自己取（没有二进制通道）。
 *
 * 对外形状与 `LiveSession` 同形（`pi-session.mjs`），server 不需要分支就能接上 SSE / snapshot。
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { UPLOAD_DIR } from "./config.mjs";
import { HttpError } from "./registry.mjs";
import { PREVIEW_MAX, activeHistoryMessages, advanceCounters, countersFromMessages, countThinkingBlocks, firstUserPreview, lastTreeLeafId, projectMessageBlocks, readHistory, readSessionRecords, sanitizeTreeEntryForWire, sessionSelection, modelChangeAlias, turnPending } from "./sessions-index.mjs";
import { ownerUnavailableMessage, readOwner, sendMailboxMessage } from "./session-owner.mjs";
import { CONNECTION } from "./protocol.mjs";
import { attachmentsOf } from "./attachments.mjs";
import { noteContentEvent } from "./pi-session.mjs";
import { isSessionExtensions } from "./pi-args.mjs";
import { REWIND_PIN_ENTRY, decodeRewindPinData, isRewindPinRecord, relaySummaryOf } from "./plugin-boundary/index.mjs";

/** 环形回放窗口（真源 = 契约 `connection.stream.replay.ringMax`）。 */
const RING_MAX = CONNECTION.ringMax;
/** tail 轮询间隔：桌面写一行 → 手机最迟 500 ms 后看到（无 token 流，够用且不烧 CPU）。 */
export const ATTACH_TAIL_MS = 500;
/**
 * 一轮「等待中」最长维持多久：owner 活着但文件再也没有收口记录（进程卡死/被 SIGSTOP）。
 * 这是兜底，不是正常收口路径 —— 正常收口只看**文件尾部消息的语义**，不看静默时长。
 */
export const ATTACH_PENDING_MAX_MS = 30 * 60_000;
/**
 * 已发 message 记录记账的上限（`rec.id` FIFO）。
 * 同一实例里同一条落盘记录只发一次：文件被截断/重写后再次读到旧记录（或客户端重连后重放投影）
 * 不能再发一遍，否则手机端会看到重复气泡、`turnIndex`/`messageCount` 也跟着涨。
 * 记账必须有界（不能无限吃内存）：超过上限就按 FIFO 淘汰最老的 id（只留最近 N 条）。
 */
export const ATTACH_EMITTED_MAX = 4096;
/** 桌面 rewind 成功后追加的 custom entry 类型（真源在 `plugin-boundary/rewind-pin.mjs`；不进 LLM 上下文）。 */
export { REWIND_PIN_ENTRY };

/**
 * 文件权威有效 leaf（不含 overlay），供 attach `get_entries` 与非 live `/entries` 共用同一口径：
 * - 普通非 session 记录带 string id ⇒ leaf = rec.id；
 * - rewind 哨兵 custom entry（`REWIND_PIN_ENTRY`）且 `data.v === 1`（编解码在边界模块）：
 *   `data.at === null` ⇒ leaf = null（根回退）；string 且存在于 entries ⇒ leaf = data.at；坏 pin 忽略（保持上一 leaf）；
 * - pin 之后的新普通记录覆盖 leaf（回到新记录 id）。
 * @param {any[]} entries 已过滤掉 `type === "session"` 头行的记录（append 顺序）
 * @returns {string|null}
 */
export function effectiveLeafIdFromRecords(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const ids = new Set();
  for (const rec of list) if (typeof rec?.id === "string" && rec.id) ids.add(rec.id);
  let leafId = null;
  for (const rec of list) {
    if (isRewindPinRecord(rec)) {
      const pin = decodeRewindPinData(rec.data, (id) => ids.has(id));
      if (pin.valid) leafId = pin.at;
      continue;
    }
    if (typeof rec?.id === "string" && rec.id) leafId = rec.id;
  }
  return leafId;
}

/** 一轮是否未收口：真源在 `sessions-index.mjs#turnPending`（磁盘行外部主人判活共用）；此处保留旧导出名。 */
export { turnPending };
/** attach 模式下允许的只读命令（与 `LiveSession.READ_ONLY_COMMANDS` 的只读子集同口径）。 */
const READ_ONLY_COMMANDS = new Set([
  "get_state",
  "get_messages",
  "get_session_stats",
  "get_entries",
  "get_available_thinking_levels",
]);
/** 写命令 → 信箱的投递方式（`steer` 本轮插话，`followUp` 等 agent 说完）。 */
const MAILBOX_COMMANDS = { prompt: "steer", steer: "steer", follow_up: "followUp" };
/**
 * attach 的图片/文件投递方式：**只给地址，不传二进制**。
 * 信箱是纯文本协议（`pi-mailbox` 一行 JSON，没有二进制字段），而主人那边的 agent 有 read 工具，
 * 所以 hub 把 base64 落到 `UPLOAD_DIR`（与 `POST /v1/upload` 同一目录/权限/命名），正文里给绝对路径。
 * 扩展名按 mimeType 推，猜不到就 `.bin`（不假装认路）。
 */
const MIME_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/heic": ".heic",
  "application/pdf": ".pdf",
};

/**
 * 一张 `{data, mimeType}` → `UPLOAD_DIR` 里的绝对路径；不可用返回 `null`（调用方记 `skipped`）。
 * 目录 0700、文件 0600、文件名 `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-attachment<ext>`
 * —— 与 `/v1/upload` 的落盘约定逐条一致，`/v1/files` 的上传根因此能直接列到它。
 */
/**
 * 单个附件的字节闸：与 `POST /v1/upload` 的 `MAX_UPLOAD` 同口径（`src/server.mjs:32`，32MB）。
 * 客户端已把图片压到长边 1568px / q82，但服务端不能信任它——不设闸的话，attach 路径能绕过
 * `/v1/upload` 的 body 限制直接写满盘。超限的那张计入 `skipped` 降级，不写盘。
 */
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

function writeAttachment(image) {
  const data = typeof image?.data === "string" ? image.data : "";
  const mimeType = typeof image?.mimeType === "string" ? image.mimeType.trim().toLowerCase() : "";
  if (!data || !mimeType) return null;
  const buf = Buffer.from(data, "base64");
  if (!buf.length || buf.length > MAX_ATTACHMENT_BYTES) return null;
  fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
  const safe = `attachment${MIME_EXT[mimeType] ?? ".bin"}`;
  const file = path.join(UPLOAD_DIR, `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${safe}`);
  fs.writeFileSync(file, buf, { mode: 0o600 });
  return file;
}

export class AttachedSession {
  /**
   * @param {{id:string, cwd:string, name?:string|null, model?:string|null, sessionFile:string,
   *          owner:object, extensions?:"all"|"none"|null, log?:(...a:any[])=>void}} opts
   */
  constructor(opts) {
    this.id = opts.id;
    this.cwd = opts.cwd;
    this.name = opts.name ?? null;
    this.model = opts.model ?? null;
    this.sessionFile = opts.sessionFile;
    this.owner = opts.owner;
    /** owner 判据临时不可用（core+CLI 均不可用）：不宣称主人已停，不按旧 PID 转发，恢复后继续跟随。 */
    this.ownerUnavailable = false;
    this.ownerReason = null;
    this.mode = "attached";
    /** attach relay server 引用（server.mjs 在 onSession 注入）；只经 status() 暴露 connected/ops。 */
    this.attachRelay = null;
    /**
     * attach leaf 覆盖（control_result / leaf_changed 先到、pin 还没落盘时优先）：
     * `{leafId, entryId, at}`；tail 读到任何新非 session 记录后清除，回到文件权威（rewind 哨兵）。
     */
    this.leafOverlay = null;
    /** per-session 扩展请求：attach 不 spawn，hub 改不了桌面写者的扩展加载（回显 controllable:false）。 */
    this.extensionsRequested = isSessionExtensions(opts.extensions) ? opts.extensions : null;
    this.firstUserText = null;
    this.log = opts.log ?? (() => {});
    this.startedAt = Date.now();
    this.lastActivity = Date.now();
    /**
     * 会话内容时间（毫秒；0 = 还没有新内容）：与 LiveSession 同口径，由 noteContentEvent 推进；
     * 只读 RPC / touch() 不碰它（live 帧 updatedAt 的口径，见 pi-session.mjs）。
     */
    this.lastContentAt = 0;
    this.contentSinceSettled = false;
    this.seq = 0;
    /** seq 的命名空间（与 LiveSession 同口径）：换进程/换对象 ⇒ 客户端重置 since 游标。 */
    this.epoch = `${process.pid}:${randomUUID()}`;
    /** @type {any[]} */
    this.ring = [];
    /** @type {Set<(ev:any)=>void>} */
    this.subscribers = new Set();
    this.ready = false;
    this.closed = false;
    this.onClose = null;
    /** `activeToolEvents` 的空实现：attach 没有跨轮的工具增量（server SSE 用可选链，所以也能不实现）。 */
    this.activeTools = new Map();
    /** 顺序三元组的计数（口径与 live 相同）：turnIndex 按 user 记录推进、messageIndex 按 assistant 记录推进。 */
    this.turnIndex = 0;
    this.messageIndex = 0;
    /** toolCallId -> 声明它的 assistant 块位置（toolResult 记录 → tool_end 靠它归位，前端不按到达序猜）。 */
    this.toolBlocks = new Map();
    const selection = sessionSelection(this.sessionFile);
    this.state = {
      status: "idle",
      isStreaming: false,
      isCompacting: false,
      sessionFile: this.sessionFile,
      sessionName: this.name,
      model: selection.model ?? this.model,
      thinkingLevel: selection.thinkingLevel,
      messageCount: 0,
    };
    /** 最后一条树记录（肉眼可见的 leaf）：下一记录的 `parentId` 不等于它就说明桌面端换叶了（见 `#noteTreeRecord`）。 */
    this.treeLeafId = null;
    /** tail 游标：`consumed` = 已解析到的字节偏移（含 `partial`），`ino` = 上次看到的 inode。 */
    this.tail = { ino: null, consumed: 0, partial: Buffer.alloc(0) };
    this.lastGrowthAt = 0;
    /** 这一轮是否还没收口（见 `turnPending`）：由文件尾部最后一条 message 的语义决定。 */
    this.pendingTurn = false;
    /** 最后一条 message 的 role（user ⇒ 客户端显示「思考中…」，其余 ⇒ 「正在回答…」）。 */
    this.lastRole = null;
    /** 进入 pending 的时刻（只给 `ATTACH_PENDING_MAX_MS` 兜底用）。 */
    this.pendingSince = 0;
    /**
     * 重同步（compaction/fork 重写文件）把 pending 抹掉的时刻。非 0 表示「pending 丢了，但那不是收口证据」：
     * `#reconcileTurn` 在标记存在时绝不凭「投影里没有待收口记录」收口，只认 owner 掉线 /
     * 新终态 message 落地 / `ATTACH_PENDING_MAX_MS` 到期三条真凭据。
     */
    this.resyncPendingLostAt = 0;
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    /**
     * 已发 message 记录的**有界**记账（`rec.id`）：Set 判重 + 数组保 FIFO 淘汰顺序。
     * 重同步（compaction/fork 重写文件）不清空 —— 同一实例同一会话文件，旧记录不该再发。
     * 没有 `rec.id` 的旧格式记录不记账（不编造键，保持旧行为）。
     */
    this.emittedRecordIds = new Set();
    /** @type {string[]} */
    this.emittedRecordOrder = [];
  }

  /** 记下一条已发的 `rec.id`；已存在返回 false（调用方据此丢弃重复记录），否则入账并按 FIFO 淘汰。 */
  #rememberRecordId(id) {
    if (this.emittedRecordIds.has(id)) return false;
    this.emittedRecordIds.add(id);
    this.emittedRecordOrder.push(id);
    while (this.emittedRecordOrder.length > ATTACH_EMITTED_MAX) {
      this.emittedRecordIds.delete(this.emittedRecordOrder.shift());
    }
    return true;
  }

  /** 打开：只读投影一次（不 spawn、不抢锁），然后开始 tail。 */
  async start() {
    if (!fs.existsSync(this.sessionFile)) {
      throw new HttpError(404, `session file not found: ${this.sessionFile}`, "unknown_session");
    }
    this.log("attach mode", this.id, `owner pid ${this.owner.pid}`, this.sessionFile);
    const messages = this.#refreshProjection();
    // 续接已有历史：与 LiveSession.adoptCounters 同口径，按活动路径种入 turnIndex/messageIndex。
    // 否则计数从 0 起，attach 后新落盘记录会从 L1:1 起与历史首条 assistant 撞号。
    const counters = countersFromMessages(messages);
    this.turnIndex = counters.turnIndex;
    this.messageIndex = counters.messageIndex;
    // 打开时主人还在跑（刚发完 prompt、上游慢）⇒ 快照里就得是 running/thinking，
    // 手机进会话才显示「思考中…」而不是「已完成」。
    if (this.pendingTurn) this.state.status = this.#statusForPending();
    // 起点对齐到当前文件尾：打开会话不能把整份历史当成「刚发生」重放（客户端会看到一串重复气泡）。
    const stat = fs.statSync(this.sessionFile);
    this.tail = { ino: stat.ino, consumed: stat.size, partial: Buffer.alloc(0) };
    this.treeLeafId = lastTreeLeafId(this.sessionFile);
    this.ready = true;
    this.emit({ type: "ready", session: this.snapshot() });
    this.#scheduleTail();
    return this;
  }

  /** 只读投影：`messageCount` / 首条用户消息 / 这一轮是否还在跑（`isStreaming`）。 */
  #refreshProjection({ resynced = false } = {}) {
    const wasPending = this.pendingTurn;
    const pendingSince = this.pendingSince;
    const messages = readHistory(this.sessionFile);
    this.state.messageCount = messages.length;
    this.#syncPending(messages);
    // 重同步后投影里可能一条 message 都没有（尾行是 compaction/摘要等非 message 记录）：pending 归 false
    // 只说明「文件里眼下没有待收口记录」，**不说明** owner 这一轮结束了 —— 记下时刻，等真凭据再收口。
    if (resynced && wasPending && !this.pendingTurn) {
      this.resyncPendingLostAt = Date.now();
      this.pendingSince = pendingSince; // 30 min 兜底仍锚在进入 pending 的时刻，不因重写顺延
      this.log("attach resync pending lost", this.id, `keep ${this.#statusForPending()} until owner evidence`);
    }
    // isStreaming 的语义改成「这一轮还没收口」，不再用「最近 1.5 s 有增长」：
    // 上游慢时文件长时间不增长，但这一轮明确还在跑（尾部是 user / toolResult / 带 toolCall 的 assistant）。
    this.state.isStreaming = this.pendingTurn || this.resyncPendingLostAt > 0;
    this.adoptFirstUserText(messages);
    return messages;
  }

  /** 用一组消息（文件投影）刷新 pending 状态；进入 pending 时记时间戳（兜底超时用）。 */
  #syncPending(messages) {
    const last = [...messages].reverse().find((m) => m?.role === "user" || m?.role === "assistant" || m?.role === "toolResult") ?? null;
    this.#applyMessageState(last);
  }

  /** 一条 message 落地：更新 pending/角色/进入时刻。`turnPending` 返回 null（缺字段/不认识）时保持现状。
   *
   * `live: true` = 这条来自**新落盘的记录**（不是整份文件的重投影）：它给出了明确语义，
   * 所以重同步挂账的 `resyncPendingLostAt` 到此为止 —— 该恢复 running 就恢复，该收口就收口。 */
  #applyMessageState(message, { live = false } = {}) {
    const pending = message ? turnPending(message) : false;
    if (message) this.lastRole = message.role ?? null;
    if (pending === null) return;
    if (live) this.resyncPendingLostAt = 0;
    if (pending && !this.pendingTurn) this.pendingSince = Date.now();
    if (!pending) this.pendingSince = 0;
    this.pendingTurn = pending;
  }

  /** 等待中的状态文案口径：尾部是 user（模型还没出第一个字）⇒ thinking，其余 ⇒ running。 */
  #statusForPending() {
    return this.lastRole === "user" ? "thinking" : "running";
  }

  #scheduleTail() {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.#tick();
      } catch (err) {
        this.log("attach tail error", this.id, err.message);
      }
    }, ATTACH_TAIL_MS);
    this.timer.unref?.();
  }

  /** 一次 tail：增量读、只吃完整行、复查 owner、必要时发 settled。
   *
   * 收口判据 = **文件尾部最后一条 message 的语义**（`turnPending`），不是「文件静默多久」：
   * 上游模型慢时，user 消息落盘后可能几分钟没有新行，静默判据会把这轮误判成结束，
   * 手机端「思考中…」被清掉、会话显示成已完成（用户 2026-12-08 报的「中间断一段」）。 */
  #tick() {
    if (this.closed) return;
    const ownerState = readOwner(this.sessionFile);
    if (ownerState.ownerUnavailable) {
      // 判据不可用 ≠ 确认主人已停：保持跟随/已发状态，不发 settled/owner_gone，不按旧 PID 转发。
      if (!this.ownerUnavailable) this.log("attach owner unavailable", this.id, ownerState.reason);
      this.ownerUnavailable = true;
      this.ownerReason = ownerState.reason;
    } else if (!ownerState.alive) {
      this.ownerUnavailable = false;
      this.ownerReason = ownerState.reason;
      this.log("attach owner gone", this.id, ownerState.reason);
      this.emit({ type: "settled", aborted: false, status: "idle" });
      this.stop("owner_gone");
      return;
    } else {
      if (this.ownerUnavailable) this.log("attach owner recovered", this.id, ownerState.reason);
      this.ownerUnavailable = false;
      this.ownerReason = ownerState.reason;
      this.owner = ownerState.owner ?? this.owner;
    }

    let stat;
    try {
      stat = fs.statSync(this.sessionFile);
    } catch {
      return;
    }
    const rotated = this.tail.ino !== null && (this.tail.ino !== stat.ino || stat.size < this.tail.consumed);
    if (rotated) {
      // 文件被替换/截断（桌面 fork/压缩后重写）：静默重同步，不补发历史（否则同一句话两个气泡）。
      this.log("attach resync", this.id, `ino=${stat.ino} size=${stat.size}`);
      this.tail = { ino: stat.ino, consumed: stat.size, partial: Buffer.alloc(0) };
      this.treeLeafId = lastTreeLeafId(this.sessionFile);
      this.leafOverlay = null;
      this.#refreshProjection({ resynced: true });
      return;
    }
    this.tail.ino = stat.ino;
    if (stat.size <= this.tail.consumed) {
      this.#reconcileTurn();
      return;
    }

    const chunk = Buffer.allocUnsafe(stat.size - this.tail.consumed);
    const fd = fs.openSync(this.sessionFile, "r");
    let read = 0;
    try {
      while (read < chunk.length) {
        const got = fs.readSync(fd, chunk, read, chunk.length - read, this.tail.consumed + read);
        if (got === 0) break;
        read += got;
      }
    } finally {
      fs.closeSync(fd);
    }
    const data = Buffer.concat([this.tail.partial, chunk.subarray(0, read)]);
    this.tail.consumed += read;
    const lastNewline = data.lastIndexOf(10);
    if (lastNewline < 0) {
      // 只有半行：留着等下一次（半行 JSON 解析必失败，丢了就是永久缺一句）。
      this.tail.partial = data;
      this.lastGrowthAt = Date.now();
      // 只有半行（还没写完的消息）：先按「有内容在动」显示 running，下一 tick 解析出语义再修正。
      if (!this.pendingTurn && this.state.status === "idle") this.#markRunning("running");
      return;
    }
    this.tail.partial = data.subarray(lastNewline + 1);
    this.lastGrowthAt = Date.now();
    for (const line of data.subarray(0, lastNewline).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue; // 半行/坏行丢弃（与 readHistory 同口径）
      }
      this.#noteTreeRecord(rec);
      this.#emitRecord(rec);
    }
    // 这批记录解析完：按尾部语义对齐状态（刚落进终态 assistant ⇒ 立即收口，不再等静默计时）。
    this.#reconcileTurn();
  }

  /**
   * 按文件尾部的语义把状态对齐到「还在跑」或「已收口」；一个 tick 内最多发一次事件。
   * - pending ⇒ 保持/切到 thinking|running（**绝不**因为静默就 settled）；
   * - 非 pending ⇒ 若状态还是 running/thinking 就收口（settled + idle）。
   */
  #reconcileTurn() {
    if (this.pendingTurn) {
      if (Date.now() - this.pendingSince >= ATTACH_PENDING_MAX_MS) {
        // 兜底：owner 活着但这一轮 30 min 没有落任何收口记录（进程卡死）。收口成 idle，避免永远转圈。
        this.log("attach pending timeout", this.id, `${this.lastRole ?? "?"} > ${ATTACH_PENDING_MAX_MS}ms`);
        this.pendingTurn = false;
        this.pendingSince = 0;
        this.#settle();
        return;
      }
      this.#markRunning(this.#statusForPending());
      return;
    }
    if (this.resyncPendingLostAt) {
      // 重同步把 pending 抹掉了，但这不算收口证据：owner 心跳活着（`#tick` 顶部已复查）就继续转圈，
      // 只认 30 min 兜底 / 新终态 message 落地（清标记后走下面分支）/ owner 掉线（`#tick` 顶部）。
      if (Date.now() - (this.pendingSince || this.resyncPendingLostAt) >= ATTACH_PENDING_MAX_MS) {
        this.log("attach resync pending timeout", this.id, `${this.lastRole ?? "?"} > ${ATTACH_PENDING_MAX_MS}ms`);
        this.resyncPendingLostAt = 0;
        this.pendingSince = 0;
        this.#settle();
        return;
      }
      this.#markRunning(this.#statusForPending());
      return;
    }
    if (this.state.status === "running" || this.state.status === "thinking") this.#settle();
  }

  #settle() {
    this.state.status = "idle";
    this.state.isStreaming = false;
    this.emit({ type: "settled", aborted: false, status: "idle" });
  }

  #markRunning(status = "running") {
    this.touch();
    if (this.state.status === status) {
      this.state.isStreaming = true;
      return;
    }
    this.state.status = status;
    this.state.isStreaming = true;
    this.emit({ type: "status", status });
  }

  /**
   * 树换叶感知（dispatch-r12 U6 attach 侧）：会话文件是 append-only 的树，正常追加的新记录 `parentId`
   * 必然等于上一条记录的 `id`（`treeLeafId`）；不等 ⇒ 桌面端做完 `/tree` 后在新分支上追加（旧分支的
   * 事件已经发进 ring，重连 `since=0` 会整段回放 = 旧分支消息重新出现在底部）。此时让 ring 失效并按
   * 活动路径重算三元组（活动路径 = 这条记录的 `parentId` 沿父链回溯，与 `/history` 同一把尺
   * `activeHistoryMessages`；不含这条记录本身 —— 它随后的 `#emitRecord` 会自己推进计数）。
   * 没有 `parentId` 的旧格式 / `session` 头记录不参与（保持线性旧行为，不编造树）。
   */
  #noteTreeRecord(rec) {
    if (!rec || rec.type === "session") return;
    // 任何新树记录落盘 ⇒ 文件重新成为 leaf 权威（覆盖只在 pin/新记录落盘前兜底）。
    if (this.leafOverlay) this.leafOverlay = null;
    if (typeof rec.id !== "string" || !rec.id) return;
    const prev = this.treeLeafId;
    this.treeLeafId = rec.id;
    if (!Object.prototype.hasOwnProperty.call(rec, "parentId") || !prev) return;
    const parentId = typeof rec.parentId === "string" && rec.parentId ? rec.parentId : null;
    if (parentId === prev) return;
    const counters = countersFromMessages(activeHistoryMessages(readSessionRecords(this.sessionFile), parentId));
    this.log("attach tree switched", this.id, `leaf ${prev} → ${rec.id} (parentId=${parentId ?? "null"})`);
    this.resetRing(counters);
  }

  /**
   * 与 `LiveSession.resetRing` 同口径：丢掉换叶前的回放窗口（旧分支帧不再回放，`since=0` 回放为空），
   * 并按活动路径重算三元组计数；`seq` 仍单调，不新增 SSE 帧类型。
   * @param {{turnIndex?:number, messageIndex?:number}} [counters]
   */
  resetRing({ turnIndex, messageIndex } = {}) {
    this.ring = [];
    if (Number.isFinite(turnIndex)) this.turnIndex = turnIndex;
    if (Number.isFinite(messageIndex)) this.messageIndex = messageIndex;
  }

  /** 三元组计数按唯一口径推进一条消息（`advanceCounters`）。 */
  #bumpCounters(role) {
    const next = advanceCounters(this, role);
    this.turnIndex = next.turnIndex;
    this.messageIndex = next.messageIndex;
  }

  /**
   * 一条落盘记录 → hub 事件。
   * `user` 记录**要**发 `user_message`（attach = 桌面写者、hub 只读跟随，任何在桌面侧落盘的用户消息
   * ——TUI 手敲 / pi-auto 轻推 / 信箱投递 / handoff kickoff——都必须进 SSE，否则不刷新就看不见）。
   * 带 `source:"attach"`：与「本机发送的乐观气泡」去重由客户端做（它才知道哪个气泡是自己的），
   * 算法见 `docs/archive/attach-echo-r1/PLAN.md` §3。
   */
  #emitRecord(rec) {
    if (rec?.type === "thinking_level_change" && rec.thinkingLevel) {
      this.state.thinkingLevel = rec.thinkingLevel;
      this.emit({ type: "thinking_level", level: rec.thinkingLevel });
    }
    if (rec?.type === "model_change" || rec?.message?.role === "assistant") {
      this.state.model = modelChangeAlias(rec.message ?? rec) ?? this.state.model;
    }
    if (rec?.type === "custom_message") {
      const recId = typeof rec.id === "string" && rec.id ? rec.id : "";
      if (!recId || !this.#rememberRecordId(recId)) return;
      const records = readSessionRecords(this.sessionFile).filter((r) => r && typeof r === "object" && r.type !== "session");
      if (!records.length) return;
      const leafId = effectiveLeafIdFromRecords(records);
      if (!leafId) return;
      const hit = activeHistoryMessages(records, leafId).find((m) => m?.role === "custom" && m.entryId === recId);
      if (!hit) return;
      this.emit({
        type: "user_message",
        text: hit.text,
        ts: typeof hit.ts === "string" ? hit.ts : typeof rec.timestamp === "string" ? rec.timestamp : "",
        source: "custom_message",
        entryId: hit.entryId,
      });
      return;
    }
    if (!rec || rec.type !== "message" || !rec.message) return;
    // 同一条落盘记录只发一次：重复的 rec.id 直接丢弃（不 emit、不动 turnIndex/messageIndex/
    // messageCount/state）。缺 rec.id 的旧格式保持旧行为 —— 不编造键，否则会把消息静默吞掉。
    const recId = rec.id == null ? "" : String(rec.id);
    if (recId && !this.#rememberRecordId(recId)) return;
    const m = rec.message;
    // 每落一条 message 就刷新「这一轮还在不在跑」：收口/等待都由内容决定，不看静默时长。
    this.#applyMessageState(m, { live: true });
    const ts = m.timestamp ? new Date(m.timestamp).toISOString() : rec.timestamp ?? new Date().toISOString();
    if (m.role === "user") {
      this.#bumpCounters("user");
      this.state.messageCount += 1;
      // 正文与 `assistant_message` 同一口径（`textOf`：字符串 content 或 text 块拼接）；
      // 图片/附件只有路径文本，没有二进制通道；协议 additive `attachments[]` 由同一投影函数给出
      // （attach 转发落盘的 `[附件] path` 尾注与桌面写者落盘的内联 image 块都走 `attachmentsOf`）。
      const ev = { type: "user_message", text: textOf(m), ts, source: "attach" };
      this.noteUserText(ev.text);
      // D3：attach 的 user_message 也带已有 `rec.id` 作正式 entryId（展示/选择器/对账用；仍 attached_read_only）；
      // 老数据缺 rec.id 时不写（不伪造）。
      if (recId) ev.entryId = recId;
      const attachments = attachmentsOf(m);
      if (attachments.length) ev.attachments = attachments;
      this.emit(ev);
      return;
    }
    if (m.role === "assistant") {
      this.state.messageCount += 1;
      this.#bumpCounters("assistant");
      const messageIndex = this.messageIndex;
      const turnIndex = Math.max(1, this.turnIndex);
      // jsonl 的 `content[]` 下标就是 blockIndex（与 spawn 路径同一个投影函数）。
      const blocks = projectMessageBlocks(m, { turnIndex, messageIndex });
      for (const block of blocks) {
        if (block.type === "toolCall" && block.id) this.toolBlocks.set(block.id, { turnIndex, messageIndex, blockIndex: block.index });
      }
      this.emit({ type: "assistant_start", ts, turnIndex, messageIndex, blockIndex: null });
      // **按块序发**：以前先发全部 tool_start、最后才发带 thinking 的 assistant_message，
      // 工具卡因此永远排在「后到的思考」上方（R3 实测）。attach 没有 token 流，块内容一次到齐，
      // 用 *_end 帧表达「这一块完整了」；tool_start 仍即时发，但带上 blockIndex 让前端归位。
      for (const block of blocks) {
        if (block.type === "toolCall") {
          this.emit({ type: "tool_start", id: block.id, name: block.name, args: block.args, turnIndex, messageIndex, blockIndex: block.index });
        } else {
          this.emit({
            type: block.type === "thinking" ? "thinking_end" : "text_end",
            index: block.index,
            text: block.text,
            turnIndex,
            messageIndex,
            blockIndex: block.index,
          });
        }
      }
      this.emit({
        type: "assistant_message",
        text: textOf(m),
        thinking: thinkingOf(m),
        ts,
        stopReason: m.stopReason ?? null,
        errorMessage: m.errorMessage ?? null,
        usage: m.usage ?? null,
        model: m.model ?? null,
        provider: m.provider ?? null,
        durationMs: m.durationMs ?? null,
        turnIndex,
        messageIndex,
        blockIndex: null,
      });
      this.emit({ type: "turn_end", usage: m.usage ?? null, durationMs: m.durationMs ?? null });
      return;
    }
    if (m.role === "toolResult") {
      this.state.messageCount += 1;
      const where = m.toolCallId ? this.toolBlocks.get(m.toolCallId) : null;
      this.emit({
        type: "tool_end",
        id: m.toolCallId ?? null,
        name: m.toolName ?? null,
        isError: m.isError === true,
        durationMs: m.durationMs ?? null,
        preview: textOf(m).slice(0, 2000),
        turnIndex: where?.turnIndex ?? Math.max(1, this.turnIndex),
        messageIndex: where?.messageIndex ?? this.messageIndex,
        blockIndex: where?.blockIndex ?? null,
      });
      return;
    }
  }

  /**
   * 命令入口（形状与 `LiveSession.command` 一致）：只读走投影，prompt/steer/follow-up 走信箱，
   * 其余写命令一律 409 `attached_read_only`。
   */
  async command(type, payload = {}) {
    if (this.closed) throw new HttpError(409, `session ${this.id} is closed`, "session_closed");
    this.touch();
    const mailbox = MAILBOX_COMMANDS[type];
    if (mailbox) return this.#forward(type, payload, mailbox);
    if (type === "get_state") return this.#state();
    if (type === "get_messages") return { messages: readHistory(this.sessionFile) };
    if (type === "get_session_stats") return this.#stats();
    if (type === "get_entries") return this.#entries(payload);
    if (type === "get_available_thinking_levels") return { levels: ["off", "low", "medium", "high"] };
    if (READ_ONLY_COMMANDS.has(type)) return null;
    throw this.#readOnlyError(type);
  }

  #readOnlyError(type) {
    return new HttpError(
      409,
      `session ${this.id} is read-only here: it is owned by a live pi process (pid ${this.owner?.pid}); ` +
        `command "${type}" must be run there, or close that session first (close /steer /prompt are still forwarded)`,
      "attached_read_only",
    );
  }

  /**
   * prompt / steer / follow-up → 主人的信箱（`deliverAs` 默认 steer = 本轮插话，不等收尾）。
   * `images` 落盘成绝对路径后拼进正文（`[附件] <path>`，空行隔开），仍是一次纯文本投递。
   * 坏条目/写盘失败只降级成 `skipped`（不 500、不静默丢：返回体里数得出来）。
   */
  #forward(type, payload, deliverAs) {
    // 写前现读归属：判据不可用 ⇒ 409 session_locked（不按缓存/过时的 PID 投信箱）；
    // 确认主人已不活也拒绝（交给 tail 收口），绝不用过时 PID 转发。
    const ownerState = readOwner(this.sessionFile);
    if (ownerState.ownerUnavailable) {
      this.ownerUnavailable = true;
      this.ownerReason = ownerState.reason;
      throw new HttpError(409, ownerUnavailableMessage(this.id), "session_locked");
    }
    if (!ownerState.alive || !ownerState.owner) {
      this.ownerUnavailable = false;
      this.ownerReason = ownerState.reason;
      // 会话文件尚不存在（离线打包探针/未落盘夹具）不把缓存 owner 当「过时 PID」；
      // 已有文件但判据确认无主/已死才拒绝转发，交给 tail 收口。
      if (fs.existsSync(this.sessionFile)) {
        throw new HttpError(409, `session ${this.id} owner is no longer active (${ownerState.reason})`, "session_locked");
      }
    }
    this.ownerUnavailable = false;
    this.ownerReason = ownerState.reason;
    this.owner = ownerState.owner ?? this.owner;
    const text = typeof payload?.message === "string" ? payload.message : typeof payload?.text === "string" ? payload.text : "";
    const attachments = [];
    let skipped = 0;
    for (const image of Array.isArray(payload?.images) ? payload.images : []) {
      let written = null;
      try {
        written = writeAttachment(image);
      } catch (err) {
        this.log("attach attachment failed", this.id, err.message);
      }
      if (written) attachments.push(written);
      else skipped += 1;
    }
    if (!text.trim() && !attachments.length) throw new HttpError(400, "text is required", "empty_message");
    const refs = attachments.map((file) => `[附件] ${file}`).join("\n");
    const body = text.trim() ? (refs ? `${text}\n\n${refs}` : text) : refs;
    const file = sendMailboxMessage({ pid: this.owner.pid, text: body, from: "pi-hub", deliverAs });
    this.log("attach forward", this.id, `${type}→pid ${this.owner.pid}`, file, `attachments=${attachments.length} skipped=${skipped}`);
    this.touch();
    return {
      mode: "attached",
      owner: this.owner.pid,
      forwarded: true,
      deliverAs,
      file,
      command: type,
      attachments,
      skipped,
    };
  }

  /**
   * compute effective leaf from session records in append order:
   * - ordinary non-session record with string id ⇒ leaf = rec.id;
   * - rewind pin custom entry (`REWIND_PIN_ENTRY`, codec in boundary) with `data.v === 1` and `data.at` string|null ⇒ leaf = data.at
   *   (a string `at` must exist in entries; invalid/missing pins are ignored, keeping the previous leaf);
   * - overlay (`this.leafOverlay`) wins over the file until the next tail tree record clears it.
   */
  #entries(payload = {}) {
    const records = readSessionRecords(this.sessionFile);
    const entries = records.filter((rec) => rec && typeof rec === "object" && rec.type !== "session");
    const ids = new Set();
    for (const rec of entries) if (typeof rec?.id === "string" && rec.id) ids.add(rec.id);
    let leafId = effectiveLeafIdFromRecords(entries);
    if (this.leafOverlay) {
      const overlayLeaf = this.leafOverlay.leafId;
      if (overlayLeaf === null || (typeof overlayLeaf === "string" && ids.has(overlayLeaf))) leafId = overlayLeaf;
    }
    const since = typeof payload?.since === "string" && payload.since ? payload.since : null;
    let sliced = entries;
    if (since) {
      const index = entries.findIndex((rec) => rec?.id === since);
      if (index < 0) throw new HttpError(409, `since cursor ${JSON.stringify(since)} is not an entry id in this session`, "stale_cursor");
      sliced = entries.slice(index + 1);
    }
    return { entries: sliced.map(sanitizeTreeEntryForWire), leafId, nextSince: leafId ?? since };
  }

  /**
   * Record an attach leaf override (from control_result/leaf_changed) without mutating the session file.
   * Accepted shapes: `(entryId, leafId)` or `(leafId)` (entryId omitted ⇒ null).
   */
  applyLeafOverlay(entryId, leafId) {
    if (leafId === undefined) {
      leafId = entryId;
      entryId = null;
    }
    if (leafId !== null && (typeof leafId !== "string" || !leafId)) return false;
    const records = readSessionRecords(this.sessionFile).filter((rec) => rec && typeof rec === "object" && rec.type !== "session");
    const ids = new Set(records.filter((rec) => typeof rec?.id === "string" && rec.id).map((rec) => rec.id));
    const baseLeaf = effectiveLeafIdFromRecords(records);
    const currentOverlayLeaf = this.leafOverlay
      ? this.leafOverlay.leafId === null || (typeof this.leafOverlay.leafId === "string" && ids.has(this.leafOverlay.leafId))
        ? this.leafOverlay.leafId
        : baseLeaf
      : baseLeaf;
    this.leafOverlay = { leafId, entryId: typeof entryId === "string" && entryId ? entryId : null, at: Date.now() };
    const nextLeaf = leafId === null || ids.has(leafId) ? leafId : baseLeaf;
    if (nextLeaf !== currentOverlayLeaf) {
      this.resetRing(countersFromMessages(activeHistoryMessages(records, nextLeaf)));
    }
    return true;
  }

  #state() {
    this.#refreshProjection();
    return {
      sessionId: this.id,
      sessionFile: this.sessionFile,
      cwd: this.cwd,
      sessionName: this.name,
      model: this.state.model,
      thinkingLevel: this.state.thinkingLevel,
      messageCount: this.state.messageCount,
      isStreaming: this.state.isStreaming,
    };
  }

  /** 从 jsonl 聚合 `get_session_stats` 的同一字段集（`contextUsage` 需要模型窗口，attach 诚实给 null）。 */
  #stats() {
    const messages = readHistory(this.sessionFile);
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    let toolCalls = 0;
    let toolResults = 0;
    for (const m of messages) {
      if (m.role === "user") userMessages++;
      else if (m.role === "assistant") assistantMessages++;
      else if (m.role === "toolResult") toolResults++;
      toolCalls += m.toolCalls?.length ?? 0;
      if (m.role !== "assistant" || !m.usage) continue;
      const u = m.usage;
      tokens.input += u.input ?? 0;
      tokens.output += u.output ?? 0;
      tokens.cacheRead += u.cacheRead ?? 0;
      tokens.cacheWrite += u.cacheWrite ?? 0;
      tokens.total += u.totalTokens ?? (u.input ?? 0) + (u.output ?? 0);
      cost += u.cost?.total ?? 0;
    }
    return {
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      thinkingBlocks: countThinkingBlocks(messages),
      totalMessages: messages.length,
      tokens,
      cost,
      contextUsage: null,
    };
  }

  /** 写 stdin 的动作在 attach 下没有对象：不静默吞掉，按只读错误报出去。 */
  send(type) {
    throw this.#readOnlyError(type);
  }

  answerUi(uiId) {
    throw new HttpError(409, `session ${this.id} is attached (read-only): extension dialogs live in pid ${this.owner?.pid}`, "attached_read_only");
  }

  noteUserText(text) {
    if (this.firstUserText) return false;
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) return false;
    this.firstUserText = trimmed.slice(0, PREVIEW_MAX);
    return true;
  }

  adoptFirstUserText(messages) {
    if (this.firstUserText) return false;
    this.firstUserText = firstUserPreview(messages ?? readHistory(this.sessionFile));
    return Boolean(this.firstUserText);
  }

  touch() {
    this.lastActivity = Date.now();
  }

  /**
   * 与 `LiveSession.extensionsSnapshot()` 同形，但诚实声明不可控：attach 只读跟随桌面写者，
   * hub 不 spawn、无法决定那个 pi 进程加载了哪些扩展（mode/hubExtensions 未知 = null）。
   */
  extensionsSnapshot() {
    return { requested: this.extensionsRequested, mode: null, hubExtensions: null, controllable: false };
  }

  /** 与 `LiveSession.snapshot()` 同形（server 的会话列表/状态接口直接吃它）+ attach 专有字段。 */
  snapshot() {
    const relayStatus = typeof this.attachRelay?.status === "function" ? this.attachRelay.status(this.id) : null;
    return {
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      firstUserText: this.firstUserText,
      model: this.state.model,
      thinkingLevel: this.state.thinkingLevel,
      status: this.state.status,
      ready: this.ready,
      isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting,
      sessionFile: this.state.sessionFile,
      pid: this.owner?.pid ?? null,
      startedAt: new Date(this.startedAt).toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
      mode: "attached",
      ownerPid: this.owner?.pid ?? null,
      // 只增字段：与 LiveSession 同形；attached 时 controllable:false（hub 不可控）。
      extensions: this.extensionsSnapshot(),
      // 只增字段（additive）：attach relay 连接状态；旧客户端忽略。缺省未连接/空 ops。
      relay: relaySummaryOf(relayStatus),
    };
  }

  emit(event) {
    noteContentEvent(this, event);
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
   * 回放窗口（与 `LiveSession` 同口径，契约 `connection.stream.replay`）：
   * `oldestSeq` = 环形缓冲首帧（空缓冲 = `latestSeq + 1`），`latestSeq` = 最后发出的 seq。
   * @returns {{oldestSeq:number, latestSeq:number, epoch:string}}
   */
  replayWindow() {
    return {
      oldestSeq: this.ring.length ? this.ring[0].seq : this.seq + 1,
      latestSeq: this.seq,
      epoch: this.epoch,
    };
  }

  /** attach 下没有「同一子进程改挂新会话」这回事（fork 是写命令，早被 409 挡下）。 */
  rekey({ id, sessionFile, name, cwd, model }) {
    const oldId = this.id;
    this.id = id;
    this.sessionFile = sessionFile ?? this.sessionFile;
    this.name = name ?? this.name;
    this.cwd = cwd ?? this.cwd;
    if (model) this.model = model;
    this.state.sessionFile = this.sessionFile;
    this.state.sessionName = this.name;
    this.tail = { ino: null, consumed: 0, partial: Buffer.alloc(0) };
    this.treeLeafId = null;
    this.leafOverlay = null;
    return oldId;
  }

  activeToolEvents() {
    return [];
  }

  stop(reason = "stop") {
    if (this.closed) return;
    this.closed = true;
    this.state.status = "closed";
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.emit({ type: "closed", reason });
    this.onClose?.(reason);
  }
}

function textOf(m) {
  if (typeof m.content === "string") return m.content;
  return (Array.isArray(m.content) ? m.content : [])
    .filter((b) => b?.type === "text" && b.text)
    .map((b) => b.text)
    .join("\n");
}

function thinkingOf(m) {
  return (Array.isArray(m.content) ? m.content : [])
    .filter((b) => b?.type === "thinking" && b.thinking)
    .map((b) => b.thinking)
    .join("\n");
}
