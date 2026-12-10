// 监听地址/端口解析与持久化（PLAN auth-simple §2 / C2）。
// 优先级：serve --host/--port > PI_HUB_HOST/PORT > listen.json > 交互询问 > 默认。
// 纯函数 resolveListen 供测试；只有 writeListenFile/removeListenFile 碰磁盘。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 6768;
export const LISTEN_FILE_NAME = "listen.json";
/** 层优先级（高 → 低），用于把多字段来源收敛成一个 `source`。 */
const SOURCE_ORDER = ["flag", "env", "file", "prompt", "default"];

/** config.mjs 的 CONFIG_DIR 与本文件必须同源；这里单独算一份，避免循环 import。 */
export function defaultConfigDir() {
  return process.env.PI_HUB_CONFIG_DIR || path.join(os.homedir(), ".config", "pi-hub");
}

export class ListenError extends Error {
  constructor(message, { exitCode = 1 } = {}) {
    super(message);
    this.name = "ListenError";
    this.exitCode = exitCode;
  }
}

export function listenFile(configDir = defaultConfigDir()) {
  return path.join(configDir, LISTEN_FILE_NAME);
}

/** `"6768"` / 6768 → 6768；非整数或越界 → null。 */
export function parsePort(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function cleanText(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text || null;
}

/** 读 listen.json；不存在/坏 JSON/字段非法都当「文件不提供这一层」，绝不因此起不来。 */
export function readListenFile(configDir = defaultConfigDir()) {
  let raw;
  try {
    raw = fs.readFileSync(listenFile(configDir), "utf8");
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const host = cleanText(parsed.host);
  const port = parsePort(parsed.port);
  if (host === null && port === null) return null;
  return { host, port };
}

/** 写 listen.json（目录 0700、文件 0600、tmp+rename 原子替换）。返回文件路径。 */
export function writeListenFile({ host, port }, configDir = defaultConfigDir()) {
  const cleanHost = cleanText(host);
  const cleanPort = parsePort(port);
  if (!cleanHost) throw new ListenError("host 不能为空");
  if (cleanPort === null) throw new ListenError(`端口无效：${port}（应为 1..65535）`);
  const file = listenFile(configDir);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const data = `${JSON.stringify({ host: cleanHost, port: cleanPort }, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return file;
}

/** 删除 listen.json；返回是否真的删了。 */
export function removeListenFile(configDir = defaultConfigDir()) {
  try {
    fs.rmSync(listenFile(configDir));
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

export function hostPromptText() {
  return `监听地址（127.0.0.1 = 只有本机；0.0.0.0 = 局域网可连）[${DEFAULT_HOST}]: `;
}

export function portPromptText() {
  return `端口 [${DEFAULT_PORT}]: `;
}

/** IPv6 字面量在 URL 里要加方括号；`scheme` 由调用方按 TLS 状态给（默认 http）。 */
export function formatListenUrl(host, port, scheme = "http") {
  const text = String(host ?? "");
  const bracketed = text.includes(":") ? `[${text}]` : text;
  return `${scheme === "https" ? "https" : "http"}://${bracketed}:${port}`;
}

function highestSource(sources) {
  let best = "default";
  let bestIndex = SOURCE_ORDER.length;
  for (const source of sources) {
    const index = SOURCE_ORDER.indexOf(source);
    if (index >= 0 && index < bestIndex) {
      best = source;
      bestIndex = index;
    }
  }
  return best;
}

/**
 * 解析生效的 host/port（纯函数，除读一次 listen.json 外无副作用）。
 *
 * @param {object} opts
 * @param {string|null} opts.argvHost  --host
 * @param {string|number|null} opts.argvPort  --port
 * @param {Record<string,string|undefined>} opts.env  默认 process.env
 * @param {string} opts.configDir
 * @param {boolean} opts.interactive  仅当 true 且 listen.json 不存在才会调用 ask
 * @param {(prompt:string)=>string} [opts.ask]  交互问答回调；测试注入
 * @returns {{host:string, port:number, source:string, sources:{host:string,port:string},
 *            file:string, fileExists:boolean, prompted:boolean}}
 */
export function resolveListen({
  argvHost = null,
  argvPort = null,
  env = process.env,
  configDir = defaultConfigDir(),
  interactive = false,
  ask = null,
} = {}) {
  const file = listenFile(configDir);
  const fileExists = fs.existsSync(file);
  const fromFile = fileExists ? readListenFile(configDir) : null;

  const layers = [
    ["flag", { host: cleanText(argvHost), port: parsePort(argvPort) }],
    ["env", { host: cleanText(env?.PI_HUB_HOST), port: parsePort(env?.PI_HUB_PORT) }],
    ["file", { host: fromFile?.host ?? null, port: fromFile?.port ?? null }],
  ];
  const pick = (field) => {
    for (const [source, values] of layers) {
      if (values[field] !== null && values[field] !== undefined) return { value: values[field], source };
    }
    return null;
  };

  let hostPick = pick("host");
  let portPick = pick("port");
  let prompted = false;

  // 交互只在「stdin 是 TTY（调用方判定）且 listen.json 不存在」时发生。
  if (interactive && !fileExists && typeof ask === "function") {
    if (!hostPick) {
      const answer = cleanText(ask(hostPromptText()));
      hostPick = { value: answer ?? DEFAULT_HOST, source: "prompt" };
      prompted = true;
    }
    if (!portPick) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const answer = cleanText(ask(portPromptText()));
        if (answer === null) {
          portPick = { value: DEFAULT_PORT, source: "prompt" };
          break;
        }
        const parsed = parsePort(answer);
        if (parsed !== null) {
          portPick = { value: parsed, source: "prompt" };
          break;
        }
        if (attempt === 1) throw new ListenError(`端口无效：${answer}（应为 1..65535）`);
      }
      prompted = true;
    }
  }

  if (!hostPick) hostPick = { value: DEFAULT_HOST, source: "default" };
  if (!portPick) portPick = { value: DEFAULT_PORT, source: "default" };

  return {
    host: hostPick.value,
    port: portPick.value,
    source: highestSource([hostPick.source, portPick.source]),
    sources: { host: hostPick.source, port: portPick.source },
    file,
    fileExists,
    prompted,
  };
}

export const SOURCE_LABELS = Object.freeze({
  flag: "命令行 --host/--port",
  env: "环境变量 PI_HUB_HOST/PI_HUB_PORT",
  file: LISTEN_FILE_NAME,
  prompt: "本次交互输入",
  default: "默认值",
});
