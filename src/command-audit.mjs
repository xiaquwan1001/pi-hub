// 命令调用审计元数据（D22 Phase 3 / D23 Q7）。
//
// 只记最小元数据：命令名 / 来源 / sessionId / 结果码 / 耗时（毫秒）。
// 绝不记参数原文、密码/秘密答案或 prompt 正文：入口只接收已解析出的安全命令名，
// 不从请求文本里截取任意片段；序列化时只输出白名单字段。
import fs from "node:fs";
import path from "node:path";
import { CONFIG_DIR } from "./config.mjs";

export const COMMAND_AUDIT_FILE = "command-audit.log";
const SOURCES = new Set(["builtin", "extension", "subagent-steer", "self-abort", "unknown"]);
const COMMAND_NAME_RE = /^[a-z0-9][a-z0-9_.:-]{0,80}$/i;

/** 命令名只接受短标识符；不合法（例如把一堆参数/令牌塞进首 token）一律落 null。 */
export function safeAuditCommandName(name) {
  const text = String(name ?? "").replace(/^\/+/, "").trim().toLowerCase();
  return COMMAND_NAME_RE.test(text) ? text : null;
}

/** 只保留结果码（错误码或 ok），限制长度，绝不携带错误消息正文。 */
function safeResultCode(code) {
  const text = String(code ?? "").trim();
  if (/^[a-z0-9][a-z0-9_:-]{0,80}$/i.test(text)) return text.toLowerCase();
  return "error";
}

/**
 * 构造一条命令审计元数据（纯函数，字段白名单）。
 * @param {{command?:string|null, source?:string, sessionId?:string|null, resultCode?:string, durationMs?:number, now?:number}} input
 */
export function commandAuditRecord({
  command = null,
  source = "unknown",
  sessionId = null,
  resultCode = "ok",
  durationMs = 0,
  now = Date.now(),
} = {}) {
  const ms = Number(durationMs);
  return {
    kind: "command_audit",
    at: new Date(now).toISOString(),
    command: safeAuditCommandName(command),
    source: SOURCES.has(source) ? source : "unknown",
    sessionId: typeof sessionId === "string" ? sessionId.slice(0, 200) : null,
    resultCode: safeResultCode(resultCode),
    durationMs: Number.isFinite(ms) && ms >= 0 ? Math.round(ms * 1000) / 1000 : 0,
  };
}

/** 追加到 CONFIG_DIR/command-audit.log（0600，JSONL）；失败不阻断命令本身。 */
export function writeCommandAudit(record, { dir = CONFIG_DIR } = {}) {
  try {
    const file = path.join(dir, COMMAND_AUDIT_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* 权限收紧失败不阻断追加 */
    }
  } catch {
    /* 审计落盘失败不影响命令结果 */
  }
}
