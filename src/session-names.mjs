// 关闭的会话没有 Pi 写者。Hub 只存改名时的文件断点，绝不代写 jsonl、猜树的 leaf 或回拨 mtime。
// 下一次真正续跑时才让 Pi 写 session_info；断点之后的原生改名（含清名）始终优先。
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CONFIG_DIR } from "./config.mjs";

const store = path.join(CONFIG_DIR, "session-names.json");
let names;
const cursors = new Map();

function checkpoints() {
  if (names) return names;
  try {
    const doc = JSON.parse(fs.readFileSync(store, "utf8"));
    if (doc.version !== 1 || !Array.isArray(doc.names)) throw new Error("invalid session name store");
    names = new Map();
    for (const point of doc.names) {
      if (typeof point?.file !== "string" || typeof point.id !== "string" || typeof point.name !== "string" ||
          !Number.isSafeInteger(point.size) || point.size < 0 || !Number.isFinite(point.updatedAtMs)) continue;
      names.set(point.file, point);
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    names = new Map();
  }
  return names;
}

function commit(next) {
  const tmp = `${store}.${randomUUID()}.tmp`;
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, names: [...next.values()] }) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, store);
    names = next;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function identity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

// live RPC 也在发命令前取断点，成功才提交。写命令期间若同时有新消息，仍由增量判定推进内容钟。
export function nameCheckpoint(id, file, name) {
  const stat = fs.statSync(file);
  const updatedAtMs = sessionNameAt(file, stat)?.updatedAtMs ?? stat.mtimeMs;
  return { id, file, name, identity: identity(stat), size: stat.size, mtimeMs: stat.mtimeMs, updatedAtMs };
}

export function saveSessionName(point) {
  commit(new Map(checkpoints()).set(point.file, point));
  cursors.delete(point.file);
}

export function forgetSessionName(id) {
  const next = new Map(checkpoints());
  for (const [file, point] of next) {
    if (point.id !== id) continue;
    next.delete(file);
    cursors.delete(file);
  }
  if (next.size !== names.size) commit(next);
}

// 只对 Hub 改过名的文件读断点后的增量；不反复扫整份历史、不解析长消息中的正文。
// 否则新消息超过尾窗，前一条 session_info 就会再次消失。游标只缓存在内存，重启从断点重放。
function advance(file, stat, cursor) {
  const next = { ...cursor, size: stat.size, mtimeMs: stat.mtimeMs };
  const accept = (line) => {
    if (!line.trim()) return;
    if (/"(?:session_info|thinking_level_change|model_change)"/.test(line)) {
      try {
        const rec = JSON.parse(line);
        // Pi 续跑时可能自动补写模型和思考档位；两者和 session_info 一样不是消息。
        if (rec?.type === "thinking_level_change" || rec?.type === "model_change") return;
        if (rec?.type === "session_info" && typeof rec.name === "string") {
          next.name = rec.name.trim() || null;
          next.pending = false;
          return;
        }
      } catch { /* 坏行不改名，也不抑制内容时间 */ }
    }
    next.updatedAtMs = stat.mtimeMs;
  };
  const buf = Buffer.allocUnsafe(Math.min(stat.size - cursor.size, 64 * 1024));
  const fd = fs.openSync(file, "r");
  try {
    // 按字节找换行，跨块行只拼接一次，避免大消息反复拼接/扫描已读前缀。
    const parts = [];
    for (let pos = cursor.size; pos < stat.size;) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, stat.size - pos), pos);
      if (!n) return null; // 并发截短
      const chunk = buf.subarray(0, n);
      let start = 0;
      for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
        const line = chunk.subarray(start, end);
        accept((parts.length ? Buffer.concat([...parts, line]) : line).toString("utf8"));
        parts.length = 0;
      }
      if (start < n) parts.push(Buffer.from(chunk.subarray(start)));
      pos += n;
    }
    if (parts.length) accept(Buffer.concat(parts).toString("utf8")); // 半行下次从原游标重读
    else cursors.set(file, next);
    return next;
  } finally {
    fs.closeSync(fd);
  }
}

/** 名字和内容时间必须来自同一个断点；文件被替换/截短/重写时不沿用旧覆盖。 */
export function sessionNameAt(file, stat) {
  try {
    const point = checkpoints().get(file);
    if (!point) return null;
    stat ??= fs.statSync(file);
    if (point.identity !== identity(stat) || stat.size < point.size) return null;
    const cursor = cursors.get(file) ?? { ...point, pending: true };
    if (stat.size === cursor.size) return stat.mtimeMs === cursor.mtimeMs ? cursor : null;
    if (stat.size > cursor.size) return advance(file, stat, cursor);
  } catch { /* 附加元数据不可读时，列表仍可展示原生会话。 */ }
  return null;
}
