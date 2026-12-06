import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "./config.mjs";

const HEAD_BYTES = 64 * 1024;
const CACHE_TTL_MS = 3000;

/** @type {{at:number, entries:any[]}} */
let cache = { at: 0, entries: [] };
/** file -> {mtimeMs, size, meta} */
const fileCache = new Map();

function readHead(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** 只解析头部若干行；遇半行/坏行即停（读者安全：不猜）。 */
function parseHead(text) {
  const meta = { id: null, cwd: null, name: null, createdAt: null, preview: null, model: null };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      break;
    }
    if (rec.type === "session") {
      meta.id = rec.id ?? null;
      meta.cwd = rec.cwd ?? null;
      meta.createdAt = rec.timestamp ?? null;
    } else if (rec.type === "model_change") {
      meta.model = rec.model?.id ?? rec.modelId ?? meta.model;
    } else if (rec.type === "session_info") {
      if (rec.name) meta.name = rec.name;
    } else if (rec.type === "message" && rec.message?.role === "user") {
      const content = rec.message.content;
      const text =
        typeof content === "string"
          ? content
          : (content ?? [])
              .filter((b) => b?.type === "text")
              .map((b) => b.text)
              .join("\n");
      if (text) meta.preview = text.slice(0, 160);
      if (meta.name && meta.id) break;
    }
  }
  return meta;
}

function readFileMeta(file, stat) {
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.meta;
  let meta = { id: null, cwd: null, name: null, createdAt: null, preview: null, model: null };
  try {
    meta = parseHead(readHead(file));
  } catch {
    // 忽略损坏/被并发重写的文件
  }
  fileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
  return meta;
}

/**
 * 列出会话库里的一级会话文件（不追 subagent 嵌套目录）。
 * @param {{limit?:number}} [opts]
 */
export function listSessions(opts = {}) {
  const limit = opts.limit ?? 200;
  const now = Date.now();
  if (now - cache.at < CACHE_TTL_MS && !opts.force) return cache.entries.slice(0, limit);

  const entries = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
  } catch {
    cache = { at: now, entries };
    return entries;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory() || !dir.name.startsWith("--")) continue;
    const dirPath = path.join(SESSIONS_DIR, dir.name);
    let files = [];
    try {
      files = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const file = path.join(dirPath, f.name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const meta = readFileMeta(file, stat);
      entries.push({
        id: meta.id ?? f.name.replace(/\.jsonl$/, "").split("_").pop(),
        cwd: meta.cwd,
        name: meta.name,
        preview: meta.preview,
        model: meta.model,
        createdAt: meta.createdAt,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        updatedAtMs: stat.mtimeMs,
        file,
        size: stat.size,
        projectDir: dir.name.replace(/^--/, "").replace(/--$/, ""),
      });
    }
  }
  entries.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  cache = { at: now, entries };
  return entries.slice(0, limit);
}

export function findSession(sessionId) {
  const wanted = String(sessionId);
  return listSessions({ limit: 5000 }).find((e) => e.id === wanted) ?? null;
}

/**
 * 从会话文件读取历史消息（只读；按完整 JSONL 行解析，半行丢弃）。
 * @param {string} file
 * @param {{limit?:number}} [opts]
 */
export function readHistory(file, opts = {}) {
  const limit = opts.limit ?? 0; // 0 = 全部
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // 半行丢弃
    }
    if (rec.type !== "message") continue;
    const m = rec.message;
    if (!m) continue;
    const blocks = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content ?? "" }];
    const textParts = [];
    const thinkingParts = [];
    const toolCalls = [];
    for (const b of blocks) {
      if (b?.type === "text" && b.text) textParts.push(b.text);
      else if (b?.type === "thinking" && b.thinking) thinkingParts.push(b.thinking);
      else if (b?.type === "toolCall") {
        // pi 落盘（以及 RPC get_messages）里的工具参数键是 `arguments`，
        // 以前只读 `b.args` ⇒ 历史回放的 toolCalls[].args 恒为 null，网页端展开工具卡
        // 只剩「输出」段看不到命令本体（R5 实测）。两条键都收，`args` 留着兼容旧夹具。
        toolCalls.push({ id: b.id, name: b.name, args: b.arguments ?? b.args ?? null });
      }
    }
    out.push({
      entryId: rec.id,
      role: m.role,
      text: textParts.join("\n"),
      // 思考正文：以前不回放，客户端「过程」折叠块重开会话后读不到思考内容（R4 实测）。
      // 无 thinking 块时是空串，旧客户端忽略这个字段，契约向后兼容。
      thinking: thinkingParts.join("\n"),
      // toolResult 靠它并回对应工具卡片（多工具轮次里只看「上一条 tool」会堆错位置）。
      toolCallId: m.toolCallId ?? null,
      // toolResult 行才有的字段：客户端拿它显示「完成 · 耗时」与错误色，没有就回退到「完成」。
      toolName: m.toolName ?? null,
      isError: m.isError === true,
      toolCalls,
      ts: m.timestamp ? new Date(m.timestamp).toISOString() : rec.timestamp,
      usage: m.usage ?? null,
      model: m.model ?? null,
      provider: m.provider ?? null,
      durationMs: m.durationMs ?? null,
      stopReason: m.stopReason ?? null,
    });
  }
  return limit > 0 ? out.slice(-limit) : out;
}