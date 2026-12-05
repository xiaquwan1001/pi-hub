import { MAX_LIVE, EVICT_IDLE_MS } from "./config.mjs";
import { LiveSession, unknownEventStats } from "./pi-session.mjs";

export class HttpError extends Error {
  constructor(status, message, code = undefined) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class Registry {
  /** @param {{log?:(...a:any[])=>void, createSession?:(opts:any)=>any}} [deps] */
  constructor({ log = () => {}, createSession = (opts) => new LiveSession(opts) } = {}) {
    this.log = log;
    this.createSession = createSession;
    /** @type {Map<string, LiveSession>} */
    this.live = new Map();
  }

  /**
   * 空闲即可淘汰：不在跑、不在压缩、且已 settled。
   * 注意真实 `LiveSession` 把这三项放在 `this.state` 里（`pi-session.mjs:42`），
   * 没有同名实例属性；这里必须走 `state ?? session`，否则生产路径 evict 恒为空操作。
   */
  #isEvictableIdle(session) {
    const st = session.state ?? session;
    return st.status === "idle" && !st.isStreaming && !st.isCompacting;
  }

  /**
   * 唯一一份阈值逻辑：按 lastActivity 升序返回超过 thresholdMs 未活动的会话。
   * onlyIdle=true 时只算空闲会话（evictIdle）；false 时全部超时项（reap）。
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
   * 撞 MAX_LIVE 时的腾位：淘汰最久空闲的一个会话。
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
   * 打开（或复用）一个会话子进程。「一写」由 registry + lock 文件共同保证。
   * @param {{id:string, cwd:string, name?:string|null, model?:string|null}} opts
   */
  async open(opts) {
    const existing = this.get(opts.id);
    if (existing) return existing;
    if (this.live.size >= MAX_LIVE) {
      const evicted = this.evictIdle(EVICT_IDLE_MS);
      if (evicted) this.log("open", opts.id, `evicted ${evicted}`);
    }
    if (this.live.size >= MAX_LIVE) {
      const evictable = this.#expired(EVICT_IDLE_MS, Date.now(), { onlyIdle: true }).length;
      const idle = [...this.live.values()].filter((s) => this.#isEvictableIdle(s)).length;
      throw new HttpError(
        429,
        `too many live sessions (max ${MAX_LIVE}); evictable ${evictable}, idle ${idle} (eviction needs ${EVICT_IDLE_MS}ms idle); close a session or wait for idle eviction`,
        "too_many_live",
      );
    }
    const session = this.createSession({ ...opts, log: this.log });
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
    return session;
  }

  /** fork 后把同一个子进程从旧 id 改挂到新 id。 */
  rekey(oldId, newId, session) {
    if (this.live.get(oldId) === session) this.live.delete(oldId);
    this.live.set(newId, session);
  }

  /** 空闲回收：长时间无活动的会话子进程退出，历史留在会话文件里。返回淘汰数量。 */
  reap(idleMs) {
    let reaped = 0;
    for (;;) {
      const [candidate] = this.#expired(idleMs, Date.now(), { onlyIdle: false });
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