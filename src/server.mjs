import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AUTH_DISABLED, HEARTBEAT_MS, HOST, IDLE_MS, PORT, SESSIONS_DIR, UPLOAD_DIR, ensureToken, readToken } from "./config.mjs";
import { findSession, listSessions, readHistory } from "./sessions-index.mjs";
import { HttpError, Registry } from "./registry.mjs";
import { listModels, rpcOnce } from "./rpc-once.mjs";
import { extensionPaths, piArgs } from "./pi-args.mjs";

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

let commandsCache = { at: 0, value: null };
/** 可发现的斜杠命令（扩展 / prompt 模板 / skill），缓存 5 分钟。 */
async function listCommands() {
  if (Date.now() - commandsCache.at < 5 * 60 * 1000 && commandsCache.value) return commandsCache.value;
  const data = await rpcOnce("get_commands", {}, { timeoutMs: 30000 });
  const commands = (data?.commands ?? []).map((c) => ({
    name: c.name,
    description: c.description ?? null,
    source: c.source ?? null,
    sourceInfo: c.sourceInfo ?? null,
  }));
  commandsCache = { at: Date.now(), value: commands };
  return commands;
}

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".zip": "application/zip",
};

function mimeForFile(file) {
  return MIME_BY_EXT[path.extname(file).toLowerCase()] ?? "application/octet-stream";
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

const MAX_SESSIONS_LIMIT = 1000;
/**
 * 会话快照里的 `model` 是完整对象（id/name/provider/baseUrl…），
 * 但列表接口对外约定是字符串别名（客户端直接拿它做筛选/展示）。
 * 不转换时客户端 `JSONObject.optString("model")` 会拿到整段 JSON，
 * 底栏模型 chip 就变成「…/127.0.0.1」（实测）。
 */
function modelAlias(model) {
  if (!model) return null;
  if (typeof model === "string") return model;
  if (model.provider && model.id) return `${model.provider}/${model.id}`;
  return model.id ?? null;
}
/** pi 的会话 id 是 UUID（大小写不论）；用来把「文件名被误当 id」的 artifact 行筛掉。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `GET /v1/extensions` 的正文：当前进程拉 pi 时真正会加载的扩展。
 * hub 用 `--no-extensions -e <path>` 起 pi，生效列表就是 extensionPaths() 的结果；
 * 每个路径做一次存在性探测（缺失=加载必然失败）。extras 是除扩展之外的启动参数。
 */
function describeExtensions() {
  const extensions = extensionPaths().map((p) => {
    try {
      if (!fs.statSync(p).isFile()) return { path: p, ok: false, error: "not a file" };
      return { path: p, ok: true };
    } catch (err) {
      return { path: p, ok: false, error: err.code === "ENOENT" ? "not found" : err.message };
    }
  });
  const args = piArgs({});
  const extras = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-e") {
      i++;
      continue;
    }
    extras.push(args[i]);
  }
  return {
    extensions,
    extras,
    source: process.env.PI_HUB_EXTENSIONS === undefined ? "default" : "env",
  };
}

/**
 * 会话库 + 存活状态合并。
 * `limit` 省略时保持旧行为（磁盘侧 200 条 + 未落盘的 live 行，不做合并截断）；
 * `before` 是 `updatedAt` ISO 游标，只保留严格早于它的条目。
 */
function mergedSessions(registry, { limit, before } = {}) {
  const cap = limit === undefined ? 200 : Math.min(limit, MAX_SESSIONS_LIMIT);
  const cutoff = before ? Date.parse(before) : null;
  if (before && !Number.isFinite(cutoff)) throw new HttpError(400, "before must be an ISO timestamp", "invalid_before");
  const live = new Map(registry.list().map((s) => [s.id, s]));
  const diskRows = listSessions({ limit: cutoff === null ? cap : MAX_SESSIONS_LIMIT });
  const rows = diskRows.map((entry) => {
    const session = live.get(entry.id);
    return {
      id: entry.id,
      name: session?.name ?? entry.name,
      preview: entry.preview,
      cwd: entry.cwd,
      model: modelAlias(session?.model ?? entry.model),
      updatedAt: entry.updatedAt,
      createdAt: entry.createdAt,
      live: Boolean(session),
      status: session?.status ?? null,
    };
  });
  for (const [id, session] of live) {
    if (rows.some((r) => r.id === id)) continue;
    // registry.list() 返回的已经是快照，不要再调 .snapshot()
    rows.unshift({ id, name: session.name, preview: null, cwd: session.cwd, model: modelAlias(session.model), updatedAt: session.lastActivity, createdAt: session.startedAt, live: true, status: session.status });
  }
  // 游标对所有行生效（包括未落盘的 live 行），保证「严格小于 updatedAt」
  const kept = cutoff === null ? rows : rows.filter((r) => Date.parse(r.updatedAt) < cutoff);
  // 去重：同一个会话文件可能在多个项目目录里各有一份（扫出来 id 相同）；
  // 子代理 artifact（*_worker_transcript.jsonl）会被文件名解析成 id "transcript" 这种非会话行。
  // 不去重的话客户端 LazyColumn 直接崩（Key was already used），且 findSession 会拿到错的会话。
  const seen = new Map();
  const unique = [];
  for (const r of kept) {
    if (!UUID_RE.test(r.id) && !r.cwd && !r.createdAt && !r.name && !r.preview) continue;
    const prev = seen.get(r.id);
    if (!prev) {
      seen.set(r.id, r);
      unique.push(r);
      continue;
    }
    // 同一 id 多行：字段级合并（空值被非空覆盖），排序位保留先到（更新）那行。
    // 真例：同一会话文件在两个项目目录各一份，其中一份是空文件——只丢掉它会让会话变成幽灵行。
    for (const k of ["name", "preview", "cwd", "model", "createdAt"]) if (!prev[k] && r[k]) prev[k] = r[k];
  }
  // 无论是否带 before，都按 cap 截断：否则 `?before=...` 会绕过默认 200（实测曾回 1001 行）
  return unique.slice(0, cap);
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
  // 重连补状态：仍在校的工具（无 `id:` 行、不占 seq，避免污染 since 回放）
  for (const ev of session.activeToolEvents?.() ?? []) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  const heartbeat = setInterval(() => {
    // 注释帧给老客户端保活；data 帧给 EventSource 类客户端做静默判死（注释对它是不可见的）
    res.write(": ping\n\n");
    res.write(`data: ${JSON.stringify({ type: "heartbeat", ts: Date.now() })}\n\n`);
  }, HEARTBEAT_MS);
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
        return json(res, 200, { ok: true, version: "0.2.0", liveSessions: registry.list().length, idleMs: IDLE_MS });
      }

      // GET /v1/models
      if (method === "GET" && url.pathname === "/v1/models") {
        const models = await listModels().catch((err) => {
          throw new HttpError(503, `cannot list models: ${err.message}`);
        });
        return json(res, 200, { models });
      }

      // GET /v1/extensions  (当前实例实际加载的扩展 + 除扩展外的启动参数)
      if (method === "GET" && url.pathname === "/v1/extensions") {
        return json(res, 200, describeExtensions());
      }

      // GET /v1/sessions?limit=&before=
      if (method === "GET" && url.pathname === "/v1/sessions") {
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam === null ? undefined : Number(limitParam);
        if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
          throw new HttpError(400, "limit must be a positive integer", "invalid_limit");
        }
        return json(res, 200, { sessions: mergedSessions(registry, { limit, before: url.searchParams.get("before") }) });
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

        // GET /v1/sessions/:id/stats
        if (method === "GET" && leaf === "stats") {
          const session = await requireLive(registry, sessionId);
          const data = await session.command("get_session_stats");
          return json(res, 200, {
            stats: {
              userMessages: data?.userMessages ?? 0,
              assistantMessages: data?.assistantMessages ?? 0,
              toolCalls: data?.toolCalls ?? 0,
              toolResults: data?.toolResults ?? 0,
              totalMessages: data?.totalMessages ?? 0,
              tokens: data?.tokens ?? null,
              cost: data?.cost ?? 0,
              contextUsage: data?.contextUsage ?? null,
            },
          });
        }

        // GET /v1/sessions/:id/entries?since=&limit=
        if (method === "GET" && leaf === "entries") {
          const since = url.searchParams.get("since") || null;
          const limit = Number(url.searchParams.get("limit") ?? 0);
          const session = await requireLive(registry, sessionId);
          // pi 在 since 不匹配任何 entry id 时回 success:false（command() 只在这个分支带 .command）
          const data = since
            ? await session.command("get_entries", { since }).catch((err) => {
                if (err.command === "get_entries") throw new HttpError(409, err.message, "stale_cursor");
                throw new HttpError(500, err.message);
              })
            : await session.command("get_entries");
          const entries = Array.isArray(data?.entries) ? data.entries : [];
          const leafId = data?.leafId ?? null;
          return json(res, 200, {
            entries: Number.isFinite(limit) && limit > 0 ? entries.slice(-limit) : entries,
            leafId,
            nextSince: leafId ?? since,
          });
        }

        // POST /v1/sessions/:id/queue/clear
        if (method === "POST" && leaf === "queue" && parts[4] === "clear") {
          const session = await requireLive(registry, sessionId);
          const data = await session.command("clear_queue");
          return json(res, 200, { steering: data?.steering ?? [], followUp: data?.followUp ?? [] });
        }

        // POST /v1/sessions/:id/retry/abort
        if (method === "POST" && leaf === "retry" && parts[4] === "abort") {
          const session = await requireLive(registry, sessionId);
          await session.command("abort_retry");
          return json(res, 200, { ok: true });
        }

        // POST /v1/sessions/:id/export  (忽略客户端 outputPath，只写 UPLOAD_DIR/exports)
        if (method === "POST" && leaf === "export") {
          const session = await requireLive(registry, sessionId);
          const dir = path.resolve(UPLOAD_DIR, "exports");
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          fs.chmodSync(dir, 0o700);
          const file = path.join(dir, `${path.basename(sessionId)}-${Date.now()}.html`);
          const data = await session.command("export_html", { outputPath: file }).catch((err) => {
            // pi 对空会话回 success:false "Nothing to export yet"（无 data），别当 500
            if (err.command === "export_html" && /nothing to export/i.test(err.message)) {
              throw new HttpError(409, err.message, "nothing_to_export");
            }
            throw err;
          });
          const exported = path.resolve(data?.path ?? file);
          if (path.dirname(exported) !== dir) throw new HttpError(500, `export wrote outside exports dir: ${exported}`);
          // pi 按默认 umask 落盘（0644），统一收紧到 0600
          fs.chmodSync(exported, 0o600);
          const stat = fs.statSync(exported);
          log("export", exported, stat.size);
          return json(res, 200, { path: exported, size: stat.size });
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
          // 扩展命令里可能 await 一个对话框；pi 会等命令处理完才回 prompt 响应，
          // 所以这里不能用默认 30s（否则客户端还没看到 ui_request 就收到 409 prompt_rejected）。
          const data = await session.command("prompt", payload, { timeoutMs: 5 * 60 * 1000 }).catch((err) => {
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

        // POST /v1/sessions/:id/lease  只续活动时间，绝不 spawn（手机前台服务保活用）
        if (method === "POST" && leaf === "lease") {
          const session = registry.get(sessionId);
          if (!session) return json(res, 200, { ok: true, live: false, status: null });
          session.touch();
          return json(res, 200, { ok: true, live: true, status: session.state?.status ?? null });
        }

        // 设置类开关：{enabled} / {mode}
        if (method === "POST" && (leaf === "auto-compaction" || leaf === "auto-retry")) {
          const body = await readJsonBody(req);
          if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
          const session = await requireLive(registry, sessionId);
          const cmd = leaf === "auto-compaction" ? "set_auto_compaction" : "set_auto_retry";
          await session.command(cmd, { enabled: body.enabled });
          return json(res, 200, { ok: true, enabled: body.enabled });
        }

        if (method === "POST" && (leaf === "steering-mode" || leaf === "follow-up-mode")) {
          const body = await readJsonBody(req);
          if (body.mode !== "all" && body.mode !== "one-at-a-time") {
            throw new HttpError(400, 'mode must be "all" or "one-at-a-time"', "invalid_mode");
          }
          const session = await requireLive(registry, sessionId);
          const cmd = leaf === "steering-mode" ? "set_steering_mode" : "set_follow_up_mode";
          await session.command(cmd, { mode: body.mode });
          return json(res, 200, { ok: true, mode: body.mode });
        }

        // POST /v1/sessions/:id/ui/:uiId  回答扩展 UI 对话框
        // body: {value} | {confirmed} | {cancelled:true}
        if (method === "POST" && leaf === "ui" && parts[4]) {
          const body = await readJsonBody(req);
          const session = registry.get(sessionId);
          if (!session) throw new HttpError(404, `session ${sessionId} is not live`, "not_live");
          const hasAnswer =
            body.cancelled === true || typeof body.value === "string" || typeof body.confirmed === "boolean";
          if (!hasAnswer) throw new HttpError(400, "value, confirmed or cancelled is required");
          try {
            session.answerUi(parts[4], body);
          } catch (err) {
            throw new HttpError(err.statusCode ?? 409, err.message, err.code ?? "unknown_ui_request");
          }
          return json(res, 200, { ok: true });
        }
      }

      // GET /v1/commands  (扩展命令 / prompt 模板 / skill；缓存 5 min)
      if (method === "GET" && url.pathname === "/v1/commands") {
        const commands = await listCommands().catch((err) => {
          throw new HttpError(503, `cannot list commands: ${err.message}`);
        });
        return json(res, 200, { commands });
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

      // GET /v1/files?path=/abs/file  (下载 UPLOAD_DIR 子树内的文件；export 分享用)
      if (method === "GET" && url.pathname === "/v1/files") {
        const raw = url.searchParams.get("path");
        if (!raw) throw new HttpError(400, "path is required");
        let root;
        try {
          root = fs.realpathSync(UPLOAD_DIR);
        } catch {
          throw new HttpError(404, `upload dir does not exist: ${UPLOAD_DIR}`, "file_not_found");
        }
        let real;
        try {
          real = fs.realpathSync(path.resolve(raw));
        } catch {
          throw new HttpError(404, `file not found: ${raw}`, "file_not_found");
        }
        if (real !== root && !real.startsWith(root + path.sep)) {
          throw new HttpError(403, "path outside upload dir", "path_not_allowed");
        }
        const stat = fs.statSync(real);
        if (!stat.isFile()) throw new HttpError(404, "not a file", "file_not_found");
        res.writeHead(200, {
          "content-type": mimeForFile(real),
          "content-length": stat.size,
          "content-disposition": `attachment; filename="${encodeURIComponent(path.basename(real))}"`,
          "cache-control": "no-store",
        });
        const stream = fs.createReadStream(real);
        stream.on("error", () => res.destroy());
        stream.pipe(res);
        return;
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