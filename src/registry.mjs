import { EVICT_IDLE_MS } from "./config.mjs";
import { resolveMaxLive } from "./settings.mjs";
import { LiveSession, unknownEventStats } from "./pi-session.mjs";
import { AttachedSession } from "./attached-session.mjs";
import { readOwner, livePlan } from "./session-owner.mjs";

export class HttpError extends Error {
  constructor(status, message, code = undefined) {
    super(message);
    this.status = status;
    this.code = code;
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
  /** @param {{log?:(...a:any[])=>void, createSession?:(opts:any)=>any, onLiveEvent?:(ev:any)=>void, isParked?:(row:any)=>boolean}} [deps] */
  constructor({ log = () => {}, createSession = (opts) => new LiveSession(opts), onLiveEvent = null, isParked = null } = {}) {
    this.log = log;
    this.createSession = createSession;
    /** 存活会话状态变化回调（server 用它广播 additive 全局 SSE 帧）；缺省 = 不通知（单测/CLI）。 */
    this.onLiveEvent = onLiveEvent;
    /** pi-auto 联动（判活）：`(row) => boolean`，缺省 null = 不联动（parked 恒 false）。 */
    this.isParked = isParked;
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

  /** 会话关闭原因 → 稳定的 SSE reason 词表（`stop` / `reap` / `evict`）。 */
  #closeReason(reason) {
    if (reason === "idle") return "reap";
    if (reason === "evicted") return "evict";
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
      this.#emitLive({
        id: snap.id ?? fallbackId,
        cwd: snap.cwd ?? fallbackCwd,
        live,
        status: snap.status ?? null,
        isStreaming: Boolean(snap.isStreaming),
        isCompacting: Boolean(snap.isCompacting),
        pid: snap.pid ?? session.pid ?? null,
        updatedAt: snap.lastActivity ?? new Date().toISOString(),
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
    // pi-auto 联动（判活）：parked（keepAlive / 有 pending timer / 未结单 bg）不是「可回收空闲」，
    // 与 evictIdle/reap 同一口径（只影响 onlyIdle 资格，不改 lastActivity 阈值）。
    return !this.#sessionParked(session);
  }

  /** 会话是否被 pi-auto 标为 parked（注入回调抛错/缺省一律 false = fail-open）。 */
  #sessionParked(session) {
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
   * 唯一一份阈值逻辑：按 lastActivity 升序返回超过 thresholdMs 未活动的会话。
   * onlyIdle=true 时只算「可回收空闲」会话（reap 与 evictIdle 同一口径）；
   * false 时全部超时项（当前无调用方，保留给「按时间清场」的显式场景）。
   */
  #expired(thresholdMs, now = Date.now(), { onlyIdle = false } = {}) {
    const out = [];
    for (const [id, session] of this.live) {
      if (now - session.lastActivity < thresholdMs) continue;
      if (onlyIdle && !this.#isEvictableIdle(session)) continue;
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
    // 上限每次现读（settings.json > PI_HUB_MAX_LIVE > 3）：网页/CLI 改完立即生效，不用重启 hub。
    const cap = resolveMaxLive().value;
    if (this.live.size >= cap) {
      const evicted = this.evictIdle(EVICT_IDLE_MS);
      if (evicted) this.log("open", opts.id, `evicted ${evicted}`);
    }
    if (this.live.size >= cap) {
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

  closeAll() {
    for (const [id, session] of [...this.live]) {
      try {
        session.stop("shutdown");
      } catch (err) {
        this.log("closeAll error", id, err.message);
      }
      this.live.delete(id);
    }
  }
}