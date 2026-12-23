import { EVICT_IDLE_MS, OFF_IDLE_MS, PARKED_GRACE_MS, STALE_ACTIVE_MS, WAITING_GRACE_MS } from "./config.mjs";
import { parkedStateOf, workingStateOf } from "./auto-status.mjs";
import { resolveMaxLive } from "./settings.mjs";
import { LiveSession, unknownEventStats } from "./pi-session.mjs";
import { contentUpdatedAtMs } from "./sessions-index.mjs";
import { AttachedSession } from "./attached-session.mjs";
import { readOwner, livePlan } from "./session-owner.mjs";

export class HttpError extends Error {
  constructor(status, message, code = undefined, data = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    // 只增：可选的错误体结构化附加信息（如 queue_conflict 的 `data.current` 当前权威快照）。
    if (data !== undefined) this.data = data;
  }
}

/**
 * attach 分支的运维回退开关：`PI_HUB_ATTACH=off` ⇒ 永远 spawn（等于退回「两个写者」的老行为）。
 * 每次 `open()` 现读环境变量（而不是模块常量），这样同一个进程里测/排障都能切换。
 */
function attachEnabled(env = process.env) {
  return String(env.PI_HUB_ATTACH ?? "").toLowerCase() !== "off";
}

export class Registry {
  /** @param {{log?:(...a:any[])=>void, createSession?:(opts:any)=>any, onLiveEvent?:(ev:any)=>void, onSession?:(session:any)=>void, isParked?:(row:any)=>boolean, autoDetail?:(row:any)=>object|null, offIdleMs?:number, parkedGraceMs?:number, waitingGraceMs?:number, staleActiveMs?:number}} [deps] */
  constructor({
    log = () => {},
    createSession = (opts) => new LiveSession(opts),
    onLiveEvent = null,
    onSession = null,
    isParked = null,
    autoDetail = null,
    offIdleMs = OFF_IDLE_MS,
    parkedGraceMs = PARKED_GRACE_MS,
    waitingGraceMs = WAITING_GRACE_MS,
    staleActiveMs = STALE_ACTIVE_MS,
  } = {}) {
    this.log = log;
    this.createSession = createSession;
    /** 会话对象创建后的钩子（server 用它挂 queue-shadow：影子/帧保持在 start/首帧之前就位）。 */
    this.onSession = onSession;
    /** 存活会话状态变化回调（server 用它广播 additive 全局 SSE 帧）；缺省 = 不通知（单测/CLI）。 */
    this.onLiveEvent = onLiveEvent;
    /** pi-auto 联动（判活）：`(row) => boolean`，缺省 null = 不联动（parked 恒 false）。 */
    this.isParked = isParked;
    /** pi-auto 明细（dispatch-r12 §1.2c）：`(row) => detail|null`；缺省 = 退回 isParked 布尔口径。 */
    this.autoDetail = autoDetail;
    /** 可注入阈值（测试/服务选项）：显式 off 空闲 / stale parked 宽限 / stale waiting 宽限 / 生成中超时。 */
    this.offIdleMs = offIdleMs;
    this.parkedGraceMs = parkedGraceMs;
    this.waitingGraceMs = waitingGraceMs;
    this.staleActiveMs = staleActiveMs;
    /** @type {Map<string, LiveSession>} */
    this.live = new Map();
  }

  /** 安全派发存活变化：监听方抛错不能拖垮会话生命周期。 */
  #emitLive(ev) {
    if (typeof this.onLiveEvent !== "function") return;
    try {
      this.onLiveEvent(ev);
    } catch (err) {
      this.log("live event error", err?.message ?? String(err));
    }
  }

  /** 会话关闭原因 → 稳定的 SSE reason 词表（`stop` / `reap` / `evict` / `stale`；只增不改旧词）。 */
  #closeReason(reason) {
    if (reason === "idle") return "reap";
    if (reason === "evicted") return "evict";
    if (reason === "stale") return "stale";
    return "stop";
  }

  /**
   * 给一个刚 open 的 lived 会话挂状态观察（不占它的 seq 空间）：
   * - 一 open 就报 `live:true` 当前快照；
   * - `status` / `settled` / `ready` 变化时按 (status,isStreaming,isCompacting) 去重后报 delta；
   * - `closed` 时报 `live:false`（cwd 用会话自己的 cwd，reap/evict 后 registry 已删也还在）。
   * 没有 subscribe/snapshot 的测试 stub 跳过（旧单测注入的 stubs 不带订阅面）。
   * @param {any} session
   */
  #watchLive(session) {
    if (typeof session?.subscribe !== "function") return;
    const fallbackId = session.id;
    const fallbackCwd = session.cwd ?? "";
    let lastKey = null;
    const snapshot = () => (typeof session.snapshot === "function" ? session.snapshot() : {});
    const push = (live, reason = null) => {
      const snap = snapshot();
      const key = `${live}|${snap.status ?? ""}|${Boolean(snap.isStreaming)}|${Boolean(snap.isCompacting)}|${snap.cwd ?? fallbackCwd}`;
      if (reason === null && key === lastKey) return;
      lastKey = key;
      // live 帧的 `updatedAt` 只给内容时间（文件 mtime / 内容钟 / 会话创建时间）——
      // 不能用 `snap.lastActivity`（只读 RPC / lease 会刷新它）或当前时间：那会把刚读过的会话推成未读。
      const contentMs = contentUpdatedAtMs(snap.sessionFile ?? session.sessionFile, session.lastContentAt);
      const updatedAt =
        contentMs > 0
          ? new Date(contentMs).toISOString()
          : typeof snap.startedAt === "string" && snap.startedAt
            ? snap.startedAt
            : Number.isFinite(snap.startedAt)
              ? new Date(snap.startedAt).toISOString()
              : null;
      this.#emitLive({
        id: snap.id ?? fallbackId,
        cwd: snap.cwd ?? fallbackCwd,
        live,
        status: snap.status ?? null,
        isStreaming: Boolean(snap.isStreaming),
        isCompacting: Boolean(snap.isCompacting),
        pid: snap.pid ?? session.pid ?? null,
        updatedAt,
        reason,
      });
    };
    push(true);
    // since=MAX_SAFE_INTEGER：不回放环形缓冲里的历史事件，只接之后的新事件。
    session.subscribe((ev) => {
      if (ev?.type === "closed") {
        push(false, this.#closeReason(ev.reason));
        return;
      }
      if (ev?.type === "status" || ev?.type === "settled" || ev?.type === "ready") push(true);
    }, Number.MAX_SAFE_INTEGER);
  }

  /**
   * 空闲即可淘汰：不在跑、不在压缩、且已 settled。
   * 注意真实 `LiveSession` 把这三项放在 `this.state` 里（`pi-session.mjs:42`），
   * 没有同名实例属性；这里必须走 `state ?? session`，否则生产路径 evict 恒为空操作。
   */
  #isEvictableIdle(session) {
    const st = session.state ?? session;
    if (!(st.status === "idle" && !st.isStreaming && !st.isCompacting)) return false;
    // dispatch-r12 §1.2：activeTools 非空也算 active（干活中永不判可回收），即便 status 还没翻成 running。
    const tools = session.activeTools ?? st.activeTools;
    if ((tools && typeof tools.size === "number" && tools.size > 0) || (Array.isArray(tools) && tools.length > 0)) return false;
    // pi-auto 联动（判活）：真 parked（pendingTimers / pendingBg / keepAlive）不是「可回收空闲」，
    // 与 evictIdle/reap 同一口径（阈值细化见 #effectiveThresholdMs；keepAlive 永久豁免，仅 stale parked 不豁免）。
    return !this.#sessionParked(session);
  }

  /** 给 pi-auto 明细回调组装行输入（抛错/缺省 ⇒ null = fail-open 走旧布尔口径）。 */
  #autoDetailFor(session) {
    if (typeof this.autoDetail !== "function") return null;
    try {
      const snap = typeof session.snapshot === "function" ? session.snapshot() : session;
      const detail = this.autoDetail({
        id: snap?.id ?? session.id,
        pid: snap?.pid ?? session.pid ?? null,
        cwd: snap?.cwd ?? session.cwd ?? "",
      });
      return detail && typeof detail === "object" ? detail : null;
    } catch {
      return null;
    }
  }

  /**
   * 会话是否「免回收 parked」（Q5/D1；与展示同一 helper `parkedStateOf`）：
   * - keepAlive=true 永久豁免（stale waiting / stale parked 都不覆盖）；
   * - 有未来 timer/bg 或有效 waiting 豁免；keepAlive=false 且无未来 timer/bg、全部等待/唤醒已逾期
   *   ⇒ stale waiting/stale parked 不豁免（展示同口径 parked=false）；
   * - 无明细/不可用（contract 不可用/注入抛错/只有旧布尔回调）：按 `isParked` 布尔 fail-open（旧行为）。
   */
  #sessionParked(session) {
    const detail = this.#autoDetailFor(session);
    if (detail) {
      const state = parkedStateOf(detail, Date.now(), {
        parkedGraceMs: this.parkedGraceMs,
        waitingGraceMs: this.waitingGraceMs,
        offIdleMs: this.offIdleMs,
      });
      if (!state.failOpen) return state.exempt === true;
    }
    if (typeof this.isParked !== "function") return false;
    try {
      const snap = typeof session.snapshot === "function" ? session.snapshot() : session;
      return (
        this.isParked({
          id: snap?.id ?? session.id,
          pid: snap?.pid ?? session.pid ?? null,
          cwd: snap?.cwd ?? session.cwd ?? "",
        }) === true
      );
    } catch {
      return false;
    }
  }

  /**
   * 该会话回收用的有效阈值（Q4/Q5/D1；与 `#sessionParked` 共用 `parkedStateOf`）：
   * - stale waiting/stale parked（keepAlive=false 且无未来 timer/bg、全部逾期）⇒ 0（立刻可回收）；
   * - 显式 off（`keepAlive=false` 且无等待件）⇒ `min(thresholdMs, offIdleMs)`；
   * - 其余（keepAlive / 未来 timer-bg / 有效 waiting）⇒ 原 `thresholdMs`；
   * contract 不可用/身份不符（failOpen）⇒ 按原阈值 fail-open，不当成显式 off。
   */
  #effectiveThresholdMs(session, thresholdMs, now = Date.now()) {
    const detail = this.#autoDetailFor(session);
    if (!detail) return thresholdMs;
    const state = parkedStateOf(detail, now, {
      parkedGraceMs: this.parkedGraceMs,
      waitingGraceMs: this.waitingGraceMs,
      offIdleMs: this.offIdleMs,
    });
    if (state.failOpen || state.thresholdOverride === null) return thresholdMs;
    return Math.min(thresholdMs, state.thresholdOverride);
  }

  /**
   * 唯一一份阈值逻辑：按 lastActivity 升序返回超过 thresholdMs 未活动的会话。
   * onlyIdle=true 时只算「可回收空闲」会话（reap 与 evictIdle 同一口径）；
   * false 时全部超时项（当前无调用方，保留给「按时间清场」的显式场景）。
   */
  #expired(thresholdMs, now = Date.now(), { onlyIdle = false } = {}) {
    const out = [];
    for (const [id, session] of this.live) {
      if (onlyIdle && !this.#isEvictableIdle(session)) continue;
      const effective = this.#effectiveThresholdMs(session, thresholdMs, now);
      if (now - session.lastActivity < effective) continue;
      out.push({ id, session });
    }
    out.sort((a, b) => a.session.lastActivity - b.session.lastActivity);
    return out;
  }

  /**
   * 撞存活上限（`resolveMaxLive()`）时的腾位：淘汰最久空闲的一个会话。
   * @param {number} thresholdMs 空闲多久才算可淘汰
   * @param {{dryRun?:boolean}} [opts] dryRun 只返回会淘汰的 id，不停不删
   * @returns {string|null} 被淘汰（或将被淘汰）的 id；无可淘汰项返回 null
   */
  evictIdle(thresholdMs, { dryRun = false } = {}) {
    const [candidate] = this.#expired(thresholdMs, Date.now(), { onlyIdle: true });
    if (!candidate) return null;
    if (dryRun) return candidate.id;
    const idleSec = Math.round((Date.now() - candidate.session.lastActivity) / 1000);
    this.log("evict", candidate.id, `idle ${idleSec}s`);
    try {
      candidate.session.stop("evicted");
    } catch (err) {
      this.log("evict error", candidate.id, err.message);
    }
    this.live.delete(candidate.id);
    return candidate.id;
  }

  /**
   * 未知 pi 事件累计（跨会话聚合）。进程级单调计数：会话被淘汰后也不回落，
   * 因为「这个 hub 见过多少不认识的事件」是升级漂移的证据，不该随会话消失。
   * 直接给 `/v1/health.unknownEvents` 用。
   */
  unknownEvents() {
    return unknownEventStats().total;
  }

  get(id) {
    const s = this.live.get(id);
    return s && !s.closed ? s : null;
  }

  list() {
    return [...this.live.values()].map((s) => s.snapshot());
  }

  /**
   * 打开（或复用）一个会话子进程。「一写」由 registry（进程内）+ owner 指针（跨进程）共同保证。
   *
   * `readOnly`（peek-mode-r1）：GET 路径（`/events`、`/thinking`…）传 true。活着的指针是
   * `mode:"viewer"`（有人只是打开着）时**不 spawn**，抛既有 `404 not_live` —— 不新错误码。
   * 写路径（prompt/steer/…）不传，照旧 spawn 抢指针（= auto-upgrade），抢不到仍是 409 session_locked。
   * @param {{id:string, cwd:string, name?:string|null, model?:string|null, sessionFile?:string|null, readOnly?:boolean}} opts
   */
  async open(opts) {
    const existing = this.get(opts.id);
    if (existing) return existing;
    // 上限每次现读（settings.json > PI_HUB_MAX_LIVE > 0=不限）：网页/CLI 改完立即生效，不用重启 hub。
    const cap = resolveMaxLive().value;
    if (cap > 0 && this.live.size >= cap) {
      const evicted = this.evictIdle(EVICT_IDLE_MS);
      if (evicted) this.log("open", opts.id, `evicted ${evicted}`);
    }
    if (cap > 0 && this.live.size >= cap) {
      const evictable = this.#expired(EVICT_IDLE_MS, Date.now(), { onlyIdle: true }).length;
      const idle = [...this.live.values()].filter((s) => this.#isEvictableIdle(s)).length;
      const parked = [...this.live.values()].filter((s) => this.#sessionParked(s)).length;
      throw new HttpError(
        429,
        `too many live sessions (max ${cap}); evictable ${evictable}, idle ${idle}, parked ${parked} (eviction needs ${EVICT_IDLE_MS}ms idle); close a session or wait for idle eviction`,
        "too_many_live",
      );
    }
    const session = this.#create(opts);
    if (typeof this.onSession === "function") {
      try {
        this.onSession(session);
      } catch (err) {
        this.log("onSession error", err?.message ?? String(err));
      }
    }
    session.onClose = () => {
      if (this.live.get(session.id) === session) this.live.delete(session.id);
    };
    this.live.set(opts.id, session);
    try {
      await session.start();
    } catch (err) {
      this.live.delete(opts.id);
      throw err;
    }
    this.#watchLive(session);
    return session;
  }

  /**
   * attach / viewer 判定（PLAN §1.2 + peek-mode-r1）：两者都走同一份 `readOwner` + `livePlan`
   * （与 `pi-session.mjs#ownerConflict` 同一个翻译口，不许两处各写一套 mode 语义）。
   *   - 活 `mode:owner` 且不是本进程 ⇒ 只读跟随（`AttachedSession`）；
   *   - 活 `mode:viewer` ⇒ 只读路径 `404 not_live`（不 spawn），写路径照旧 spawn；
   *   - 无指针 / 死指针 / 指针就是自己 ⇒ 走原来的 `LiveSession`（子进程会自己抢指针成为 owner）。
   * 判不出（坏 JSON、坏心跳）一律 spawn：宁可多起一个 pi，也不静默把会话变成只读。
   * `PI_HUB_ATTACH=off`（`attachEnabled()`）把两种判定**一起**关掉：那是运维显式退回
   * 「两个写者」的老行为，viewer 也不例外。
   */
  #create(opts) {
    const plan =
      opts.sessionFile && attachEnabled()
        ? livePlan(readOwner(opts.sessionFile))
        : { kind: "spawn", owner: null, mode: null, reason: "attach-off" };
    if (plan.kind === "viewer") {
      if (opts.readOnly) throw new HttpError(404, `session ${opts.id} is not live`, "not_live");
      this.log("viewer", opts.id, `held open by live pi pid ${plan.owner.pid} (${plan.reason}) → spawn for write`);
      return this.createSession({ ...opts, log: this.log });
    }
    if (plan.kind === "attach") {
      this.log("attach", opts.id, `owned by live pi pid ${plan.owner.pid} (${plan.reason})`);
      return new AttachedSession({ ...opts, owner: plan.owner, log: this.log });
    }
    return this.createSession({ ...opts, log: this.log });
  }

  /** fork 后把同一个子进程从旧 id 改挂到新 id。 */
  rekey(oldId, newId, session) {
    if (this.live.get(oldId) === session) this.live.delete(oldId);
    this.live.set(newId, session);
  }

  /**
   * 空闲回收：长时间无活动的**可回收空闲**会话子进程退出，历史留在会话文件里。返回淘汰数量。
   * 与 evictIdle 同一口径（`#isEvictableIdle`）：流式中 / 压缩中即使 lastActivity 陈旧也不停，
   * 否则后台等待件（如 pi-auto bg job）依附的会话会在干活时被误杀。等待件持有者用
   * `POST /v1/sessions/:id/lease`（`touch()`）续活。
   */
  reap(idleMs) {
    let reaped = 0;
    for (;;) {
      const [candidate] = this.#expired(idleMs, Date.now(), { onlyIdle: true });
      if (!candidate) break;
      const idleSec = Math.round((Date.now() - candidate.session.lastActivity) / 1000);
      this.log("reap", candidate.id, `idle ${idleSec}s`);
      try {
        candidate.session.stop("idle");
      } catch (err) {
        this.log("reap error", candidate.id, err.message);
      }
      this.live.delete(candidate.id);
      reaped++;
    }
    return reaped;
  }

  /**
   * 生成中超时（dispatch-r12 §1.2c）：runtime 仍 active（running/thinking/compacting/流式/压缩/工具在跑）
   * 但 `lastActivity` 超过 `staleActiveMs` ⇒ 强制 stop（reason=`stale`，SSE reason 只增稳定词）并移出 live。
   * active 永不因 idle 阈值被回收；只有这条兜底清掉卡死的生成中会话。返回强制停止数量。
   * @param {{now?:number, staleActiveMs?:number}} [opts]
   */
  reapStaleActive({ now = Date.now(), staleActiveMs = this.staleActiveMs } = {}) {
    let stopped = 0;
    for (const [id, session] of [...this.live]) {
      const snap = typeof session.snapshot === "function" ? session.snapshot() : session;
      const active = workingStateOf(snap) || workingStateOf(session) || workingStateOf(session.state);
      if (!active) continue;
      const raw = session.lastActivity ?? snap?.lastActivity;
      const last = typeof raw === "number" ? raw : Date.parse(String(raw ?? ""));
      if (!Number.isFinite(last)) continue;
      const idle = now - last;
      if (idle < staleActiveMs) continue;
      this.log("reap stale-active", id, `active ${Math.round(idle / 1000)}s`);
      try {
        session.stop("stale");
      } catch (err) {
        this.log("reap stale-active error", id, err.message);
      }
      this.live.delete(id);
      stopped++;
    }
    return stopped;
  }

  closeAll(opts = {}) {
    for (const [id, session] of [...this.live]) {
      try {
        session.stop("shutdown", opts);
      } catch (err) {
        this.log("closeAll error", id, err.message);
      }
      this.live.delete(id);
    }
  }
}