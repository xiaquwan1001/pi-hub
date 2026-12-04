import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AUTH_DISABLED, HOST, IDLE_MS, PORT, SESSIONS_DIR, UPLOAD_DIR, ensureToken, readToken } from "./config.mjs";
import { findSession, listSessions, readHistory } from "./sessions-index.mjs";
import { HttpError, Registry } from "./registry.mjs";
import { listModels, rpcOnce } from "./rpc-once.mjs";

const MAX_BODY = 16 * 1024 * 1024; // prompt 里带 base64 图片
const MAX_UPLOAD = 32 * 1024 * 1024;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function authorized(req, token) {
  if (AUTH_DISABLED) return true;
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  const given = Buffer.from(match[1].trim());
  const expected = Buffer.from(token ?? "");
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

async function readRawBody(req, max = MAX_UPLOAD) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > max) throw new HttpError(413, "body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(chunk);
  }
  if (!total) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}


/** 把 RPC get_messages 的 content 数组规整成与会话文件相同的历史形状。 */
function normalizeMessages(messages, limit = 0) {
  const out = [];
  for (const m of messages ?? []) {
    if (!m || !m.role) continue;
    const blocks = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content ?? "" }];
    const parts = [];
    const toolCalls = [];
    for (const b of blocks) {
      if (b?.type === "text" && b.text) parts.push(b.text);
      else if (b?.type === "toolCall") toolCalls.push({ id: b.id, name: b.name, args: b.args });
    }
    const ts = typeof m.timestamp === "number" ? new Date(m.timestamp).toISOString() : (m.timestamp ?? null);
    out.push({
      entryId: m.id ?? null,
      role: m.role,
      text: parts.join("\n"),
      toolCalls,
      ts,
      usage: m.usage ?? null,
      model: m.model ?? null,
      provider: m.provider ?? null,
      durationMs: m.durationMs ?? null,
      stopReason: m.stopReason ?? null,
    });
  }
  return limit > 0 ? out.slice(-limit) : out;
}

let thinkingCache = { at: 0, value: null };
/** 默认（未开会话）时 pi 支持的推理强度，缓存 5 分钟。 */
async function defaultThinking() {
  if (Date.now() - thinkingCache.at < 5 * 60 * 1000 && thinkingCache.value) return thinkingCache.value;
  const [state, levels] = await Promise.all([
    rpcOnce("get_state", {}, { timeoutMs: 30000 }).catch(() => null),
    rpcOnce("get_available_thinking_levels", {}, { timeoutMs: 30000 }).catch(() => null),
  ]);
  const value = {
    level: state?.thinkingLevel ?? "medium",
    levels: levels?.levels ?? ["off", "low", "medium", "high"],
    model: state?.model?.id ?? null,
  };
  thinkingCache = { at: Date.now(), value };
  return value;
}

function mergedSessions(registry) {
  const live = new Map(registry.list().map((s) => [s.id, s]));
  const rows = listSessions({ limit: 200 }).map((entry) => {
    const session = live.get(entry.id);
    return {
      id: entry.id,
      name: session?.name ?? entry.name,
      preview: entry.preview,
      cwd: entry.cwd,
      model: session?.model ?? entry.model,
      updatedAt: entry.updatedAt,
      createdAt: entry.createdAt,
      live: Boolean(session),
      status: session?.status ?? null,
    };
  });
  for (const [id, session] of live) {
    if (rows.some((r) => r.id === id)) continue;
    // registry.list() 返回的已经是快照，不要再调 .snapshot()
    rows.unshift({ id, name: session.name, preview: null, cwd: session.cwd, model: session.model, updatedAt: session.lastActivity, createdAt: session.startedAt, live: true, status: session.status });
  }
  return rows;
}

async function resolveTarget(registry, sessionId) {
  const live = registry.get(sessionId);
  if (live) return { live, entry: findSession(sessionId) };
  const entry = findSession(sessionId);
  if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
  return { live: null, entry };
}

async function requireLive(registry, sessionId) {
  const live = registry.get(sessionId);
  if (live) return live;
  const { entry } = await resolveTarget(registry, sessionId);
  return registry.open({ id: entry.id, cwd: entry.cwd, name: entry.name, model: null, sessionFile: entry.file });
}

function sse(req, res, session, since) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const write = (ev) => res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
  const unsubscribe = session.subscribe(write, since);
  // 回放结束的边界：客户端首次订阅时用它区分「历史回放」与「新事件」。
  res.write(": live\n\n");
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15000);
  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

export function createHubServer() {
  const registry = new Registry({ log });
  const token = AUTH_DISABLED ? null : (readToken() ?? ensureToken());
  const reaper = setInterval(() => registry.reap(IDLE_MS), 60000);
  reaper.unref();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (!authorized(req, token)) throw new HttpError(401, "unauthorized", "unauthorized");
      const method = req.method ?? "GET";

      // GET /v1/health
      if (method === "GET" && url.pathname === "/v1/health") {
        return json(res, 200, { ok: true, version: "0.1.0", liveSessions: registry.list().length, idleMs: IDLE_MS });
      }

      // GET /v1/models
      if (method === "GET" && url.pathname === "/v1/models") {
        const models = await listModels().catch((err) => {
          throw new HttpError(503, `cannot list models: ${err.message}`);
        });
        return json(res, 200, { models });
      }

      // GET /v1/sessions
      if (method === "GET" && url.pathname === "/v1/sessions") {
        return json(res, 200, { sessions: mergedSessions(registry) });
      }

      // POST /v1/sessions
      if (method === "POST" && url.pathname === "/v1/sessions") {
        const body = await readJsonBody(req);
        const cwd = typeof body.cwd === "string" && body.cwd ? path.resolve(body.cwd) : null;
        if (!cwd) throw new HttpError(400, "cwd is required");
        if (!fs.existsSync(cwd)) throw new HttpError(400, `cwd does not exist: ${cwd}`);
        const resumeId = typeof body.id === "string" && body.id ? body.id : null;
        const entry = resumeId ? findSession(resumeId) : null;
        const id = resumeId ?? randomUUID();
        const session = await registry.open({
          id,
          cwd: entry?.cwd ?? cwd,
          name: typeof body.name === "string" ? body.name : (entry?.name ?? null),
          model: typeof body.model === "string" ? body.model : null,
          sessionFile: entry?.file ?? null,
        });
        return json(res, 201, { session: session.snapshot() });
      }

      if (parts[0] === "v1" && parts[1] === "sessions" && parts[2]) {
        const sessionId = parts[2];
        const leaf = parts[3];

        // GET /v1/sessions/:id
        if (method === "GET" && !leaf) {
          const { live, entry } = await resolveTarget(registry, sessionId);
          return json(res, 200, { session: live ? live.snapshot() : null, index: entry ? { ...entry, file: undefined } : null, live: Boolean(live) });
        }

        // GET /v1/sessions/:id/history
        if (method === "GET" && leaf === "history") {
          const limit = Number(url.searchParams.get("limit") ?? 0);
          const live = registry.get(sessionId);
          if (live) {
            const data = await live.command("get_messages");
            return json(res, 200, { source: "live", messages: normalizeMessages(data?.messages ?? [], limit) });
          }
          const entry = findSession(sessionId);
          if (!entry) throw new HttpError(404, `unknown session ${sessionId}`, "unknown_session");
          return json(res, 200, { source: "file", messages: readHistory(entry.file, { limit }) });
        }

        // GET /v1/sessions/:id/events (SSE)
        if (method === "GET" && leaf === "events") {
          const sinceParam = Number(url.searchParams.get("since") ?? req.headers["last-event-id"] ?? 0);
          const since = Number.isFinite(sinceParam) ? sinceParam : 0;
          const session = await requireLive(registry, sessionId);
          return sse(req, res, session, since);
        }

        // POST /v1/sessions/:id/prompt
        if (method === "POST" && leaf === "prompt") {
          const body = await readJsonBody(req);
          const images = Array.isArray(body.images) ? body.images.filter((i) => i?.data && i?.mimeType).slice(0, 4) : [];
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text && !images.length) throw new HttpError(400, "text or images is required");
          const session = await requireLive(registry, sessionId);
          const payload = { message: text || "请看这些图片。" };
          if (images.length) payload.images = images;
          if (typeof body.streamingBehavior === "string") payload.streamingBehavior = body.streamingBehavior;
          const data = await session.command("prompt", payload).catch((err) => {
            throw new HttpError(409, err.message, "prompt_rejected");
          });
          return json(res, 200, { disposition: data?.disposition ?? null });
        }

        // POST /v1/sessions/:id/steer
        if (method === "POST" && leaf === "steer") {
          const body = await readJsonBody(req);
          if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "text is required");
          const session = await requireLive(registry, sessionId);
          await session.command("steer", { message: body.text });
          return json(res, 200, { ok: true });
        }

        // POST /v1/sessions/:id/abort
        if (method === "POST" && leaf === "abort") {
          const session = await requireLive(registry, sessionId);
          await session.command("abort", {});
          return json(res, 200, { ok: true });
        }

        // POST /v1/sessions/:id/model  {provider, modelId}
        if (method === "POST" && leaf === "model") {
          const body = await readJsonBody(req);
          if (typeof body.provider !== "string" || typeof body.modelId !== "string") {
            throw new HttpError(400, "provider and modelId are required");
          }
          const session = await requireLive(registry, sessionId);
          const data = await session.command("set_model", { provider: body.provider, modelId: body.modelId });
          return json(res, 200, { model: data?.id ?? body.modelId });
        }

        // POST /v1/sessions/:id/thinking  {level}
        if (method === "POST" && leaf === "thinking") {
          const body = await readJsonBody(req);
          if (typeof body.level !== "string") throw new HttpError(400, "level is required");
          const session = await requireLive(registry, sessionId);
          await session.command("set_thinking_level", { level: body.level });
          return json(res, 200, { ok: true });
        }

        // POST /v1/sessions/:id/name  {name}
        if (method === "POST" && leaf === "name") {
          const body = await readJsonBody(req);
          if (typeof body.name !== "string") throw new HttpError(400, "name is required");
          const session = await requireLive(registry, sessionId);
          await session.command("set_session_name", { name: body.name });
          return json(res, 200, { name: body.name });
        }

        // GET /v1/sessions/:id/state
        if (method === "GET" && leaf === "state") {
          const session = await requireLive(registry, sessionId);
          return json(res, 200, { state: session.snapshot() });
        }

        // GET /v1/sessions/:id/thinking  (当前档位 + 该模型支持的档位)
        if (method === "GET" && leaf === "thinking") {
          const session = await requireLive(registry, sessionId);
          const [state, levels] = await Promise.all([
            session.command("get_state"),
            session.command("get_available_thinking_levels").catch(() => null),
          ]);
          return json(res, 200, {
            level: state?.thinkingLevel ?? "medium",
            levels: levels?.levels ?? ["off", "low", "medium", "high"],
            model: state?.model?.id ?? null,
          });
        }

        // POST /v1/sessions/:id/fork  {entryId?, clone?} -> 新会话
        // fork：从某个 user 消息处分叉（新会话不含该消息，返回其文本供编辑）
        // clone：复制当前分支到末尾（“从这里继续”用这个）
        if (method === "POST" && leaf === "fork") {
          const body = await readJsonBody(req);
          const session = await requireLive(registry, sessionId);
          const snap = session.snapshot();
          const clone = body.clone === true;
          const history = snap.sessionFile ? readHistory(snap.sessionFile) : [];
          const firstUserText = history.find((m) => m.role === "user")?.text ?? null;
          let entryId = null;
          let data;
          if (clone) {
            data = await session.command("clone", {});
          } else {
            entryId = typeof body.entryId === "string" && body.entryId ? body.entryId : null;
            // live 会话的 get_messages 不带 entryId，用 pi 的 get_fork_messages 按序号解析
            if (!entryId && Number.isInteger(body.userIndex)) {
              const forkable = await session.command("get_fork_messages").catch(() => null);
              entryId = forkable?.messages?.[body.userIndex]?.entryId ?? null;
            }
            if (!entryId) {
              entryId = [...history].reverse().find((m) => m.role === "user")?.entryId ?? null;
            }
            if (!entryId) throw new HttpError(400, "no user message to fork from");
            data = await session.command("fork", { entryId });
          }
          if (data?.cancelled) return json(res, 200, { cancelled: true });
          const state = await session.command("get_state");
          const newId = state?.sessionId;
          if (!newId) throw new HttpError(500, "fork did not return a new session id");
          const oldId = session.rekey({
            id: newId,
            sessionFile: state?.sessionFile ?? null,
            name: state?.sessionName ?? snap.name,
            cwd: state?.cwd ?? snap.cwd,
            model: state?.model ?? null,
          });
          registry.rekey(oldId, newId, session);
          {
            const base = (snap.name || firstUserText || "会话").trim().slice(0, 44);
            const name = base.endsWith("· 分支") ? base : `${base} · 分支`;
            await session.command("set_session_name", { name }).then(() => {
              session.name = name;
              session.state.sessionName = name;
            }).catch(() => {});
          }
          // 已连着的 SSE 客户端不用重连：直接告诉它 id 变了
          session.emit({ type: "forked", from: oldId, session: session.snapshot() });
          log("fork", oldId, "->", newId);
          return json(res, 201, {
            cancelled: false,
            text: data?.text ?? null,
            session: session.snapshot(),
          });
        }

        // DELETE /v1/sessions/:id[?delete=1]
        if (method === "DELETE" && !leaf) {
          const live = registry.get(sessionId);
          if (live) live.stop("deleted");
          if (url.searchParams.get("delete") === "1") {
            const entry = findSession(sessionId);
            if (entry) fs.rmSync(entry.file, { force: true });
            return json(res, 200, { deleted: true, file: Boolean(entry) });
          }
          return json(res, 200, { stopped: Boolean(live) });
        }

        // POST /v1/sessions/:id/compact
        if (method === "POST" && leaf === "compact") {
          const session = await requireLive(registry, sessionId);
          await session.command("compact", {});
          return json(res, 200, { ok: true });
        }
      }

      // POST /v1/upload?name=foo.pdf  (原始二进制；落盘到 UPLOAD_DIR，返回可被 agent 读取的绝对路径)
      if (method === "POST" && url.pathname === "/v1/upload") {
        const rawName = url.searchParams.get("name") || "attachment";
        const safe = path.basename(rawName).replace(/[^\w.\- ()\u4e00-\u9fa5]/g, "_").slice(-120) || "attachment";
        const buf = await readRawBody(req);
        if (!buf.length) throw new HttpError(400, "empty body");
        fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
        const file = path.join(UPLOAD_DIR, `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${safe}`);
        fs.writeFileSync(file, buf, { mode: 0o600 });
        log("upload", file, buf.length);
        return json(res, 201, { path: file, name: safe, size: buf.length });
      }

      // GET /v1/thinking  (未开会话时的默认推理强度 + 可选档位)
      if (method === "GET" && url.pathname === "/v1/thinking") {
        return json(res, 200, await defaultThinking());
      }

      // GET /v1/workspace?path=/home/x/foo  (工作区路径校验)
      if (method === "GET" && url.pathname === "/v1/workspace") {
        const raw = url.searchParams.get("path");
        if (!raw) throw new HttpError(400, "path is required");
        const abs = path.resolve(raw);
        try {
          const stat = fs.statSync(abs);
          return json(res, 200, { path: abs, exists: true, isDir: stat.isDirectory() });
        } catch {
          return json(res, 200, { path: abs, exists: false, isDir: false });
        }
      }

      // POST /v1/doctor  (诊断：能否起 pi、模型表是否可读)
      if (method === "POST" && url.pathname === "/v1/doctor") {
        const result = { pi: null, models: null, sessionsDir: null };
        try {
          const stat = fs.statSync(SESSIONS_DIR);
          result.sessionsDir = { ok: stat.isDirectory(), path: SESSIONS_DIR, sessions: listSessions({ limit: 5000, force: true }).length };
        } catch (err) {
          result.sessionsDir = { ok: false, path: SESSIONS_DIR, error: err.message };
        }
        try {
          const state = await rpcOnce("get_state", {}, { timeoutMs: 25000 });
          result.pi = { ok: true, sessionFile: state?.sessionFile ?? null, model: state?.model?.id ?? null };
        } catch (err) {
          result.pi = { ok: false, error: err.message };
        }
        try {
          const models = await listModels();
          result.models = { ok: true, count: models.length };
        } catch (err) {
          result.models = { ok: false, error: err.message };
        }
        return json(res, 200, result);
      }

      throw new HttpError(404, `no route: ${method} ${url.pathname}`, "no_route");
    } catch (err) {
      const status = err.status ?? err.statusCode ?? 500;
      if (status >= 500) log("error", req.method, url.pathname, err.stack ?? err.message);
      if (!res.headersSent) json(res, status, { error: { message: err.message, code: err.code ?? null } });
      else res.end();
    }
  });

  server.on("clientError", (_err, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch {
      // ignore
    }
  });

  return {
    server,
    registry,
    token,
    listen({ port = PORT, host = HOST } = {}) {
      return new Promise((resolve) => {
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      clearInterval(reaper);
      registry.closeAll();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}