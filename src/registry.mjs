import { MAX_LIVE } from "./config.mjs";
import { LiveSession } from "./pi-session.mjs";

export class HttpError extends Error {
  constructor(status, message, code = undefined) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class Registry {
  constructor({ log }) {
    this.log = log;
    /** @type {Map<string, LiveSession>} */
    this.live = new Map();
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
      throw new HttpError(429, `too many live sessions (max ${MAX_LIVE}); close one first`, "too_many_live");
    }
    const session = new LiveSession({ ...opts, log: this.log });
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

  /** 空闲回收：长时间无活动的会话子进程退出，历史留在会话文件里。 */
  reap(idleMs) {
    const now = Date.now();
    for (const [id, session] of [...this.live]) {
      if (now - session.lastActivity <= idleMs) continue;
      this.log("reap", id, `idle ${Math.round((now - session.lastActivity) / 1000)}s`);
      session.stop("idle");
      this.live.delete(id);
    }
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