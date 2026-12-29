// `POST /v1/sessions` 的短窗口幂等（客户端 `clientRequestId`）。
//
// 为什么要：网页连按 Enter / 连点发送时，两个 `POST /v1/sessions` 可能在首个响应返回前同时发出
// （2026-12-19 07:34 事故：两条 create 间隔 442 ms，各 spawn 出一个同名会话）。服务端每次
// `randomUUID()` 就会多建一个。语义：
//   - 同 auth 身份 + 同 `clientRequestId` 在 TTL 内只创建一次，重复/并发返回首次的同一结果；
//   - 并发同 key 共享同一个 in-flight Promise（后到者不二次 spawn，也不重复广播）；
//   - 失败不缓存（`finally` 清 in-flight，同一 key 可以重试）；
//   - 不同 key / 不同 auth 互不影响（用户主动快速新建两个会话仍然正常）；
//   - 不带 key 时行为与旧版逐字一致（不做任何去重）。
import { createHash } from "node:crypto";

/** 幂等窗口：同一 `(auth, clientRequestId)` 在 60 s 内重复提交只算一次创建。只放内存（重启即失效）。 */
export const SESSION_CREATE_IDEMPOTENCY_TTL_MS = 60 * 1000;
/** 表容量上限：键是客户端随机 UUID，正常远小于这个量；超出按最旧条目淘汰，防内存无界。 */
const MAX_ENTRIES = 500;

/**
 * 把鉴权主体归一成幂等表的 auth 维度：不同令牌/设备/浏览器会话互不命中。
 * @param {import("node:http").IncomingMessage} req
 * @param {{primary?: boolean, device?: {id?: string}|null, via?: string, sessionId?: string, user?: string}} auth
 * @returns {string}
 */
export function authIdempotencyKey(req, auth) {
  if (auth?.primary) return auth.via === "proxy" && auth.user ? `proxy:${auth.user}` : "primary";
  if (auth?.device?.id) return `device:${auth.device.id}`;
  if (auth?.via === "session") return `session:${auth.sessionId ?? ""}`;
  if (auth?.via === "cookie") {
    const cookie = String(req?.headers?.cookie ?? "");
    return `cookie:${createHash("sha256").update(cookie).digest("hex")}`;
  }
  return `via:${auth?.via ?? "unknown"}`;
}

/**
 * 建幂等器。依赖（`ttlMs` / `now`）可注入，单测用假时钟验 TTL 与失败重试。
 * @param {{ttlMs?: number, now?: () => number}} [options]
 */
export function createSessionCreateIdempotency({ ttlMs = SESSION_CREATE_IDEMPOTENCY_TTL_MS, now = Date.now } = {}) {
  /** @type {Map<string, {at: number, value: any}>} 已完成结果。 */
  const entries = new Map();
  /** @type {Map<string, Promise<any>>} 在飞创建（并发同 key 共享）。 */
  const inflight = new Map();

  const prune = () => {
    const t = now();
    for (const [key, entry] of entries) {
      if (t - entry.at >= ttlMs) entries.delete(key);
    }
    if (entries.size <= MAX_ENTRIES) return;
    const oldest = [...entries.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, entries.size - MAX_ENTRIES);
    for (const [key] of oldest) entries.delete(key);
  };

  return {
    /**
     * @template T
     * @param {string} authKey 同 `authIdempotencyKey()` 的归一结果
     * @param {string} clientRequestId 客户端幂等键（空白/非字符串 = 不去重）
     * @param {() => Promise<T>} create
     * @param {string} [scope] 额外作用域（A1：canonical cwd）；同 key 跨目标目录必须互不命中
     * @returns {Promise<{dedupe: boolean, value: T}>}
     */
    async run(authKey, clientRequestId, create, scope = "") {
      const raw = typeof clientRequestId === "string" ? clientRequestId.trim() : "";
      if (!raw) return { dedupe: false, value: await create() };
      // A1：目标目录（canonical cwd）进键；调用方即使误复用同一个 clientRequestId，两目录也不互相命中。
      const key = `${authKey}\u0000${scope ?? ""}\u0000${raw}`;
      const hit = entries.get(key);
      if (hit) {
        if (now() - hit.at < ttlMs) return { dedupe: true, value: hit.value };
        entries.delete(key);
      }
      const pending = inflight.get(key);
      if (pending) return { dedupe: true, value: await pending };

      // create() 同步起跑后就占住 in-flight 槽：第二个并发请求在第一个 await 前就能看到它。
      const promise = (async () => create())();
      inflight.set(key, promise);
      try {
        const value = await promise;
        entries.set(key, { at: now(), value });
        prune();
        return { dedupe: false, value };
      } finally {
        if (inflight.get(key) === promise) inflight.delete(key);
      }
    },
    /** 清空幂等表与在飞表（测试用）。 */
    clear() {
      entries.clear();
      inflight.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
