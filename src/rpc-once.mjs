import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { AGENT_DIR, PI_BIN } from "./config.mjs";
import { piArgs } from "./pi-args.mjs";
import { stripBridgeEnv } from "./plugin-boundary/index.mjs";
import { killChildTree, piSpawnSpec } from "./pi-spawn.mjs";

/**
 * 一次性 pi RPC 调用（用于取模型表等不属于某会话的信息）。
 * @param {string} type
 * @param {Record<string, unknown>} [payload]
 * @param {{cwd?:string, timeoutMs?:number, model?:string|null, thinkingLevel?:string|null}} [opts]
 */
export function rpcOnce(type, payload = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 20000;
  return new Promise((resolve, reject) => {
    // 同 pi-session：Windows 上 pi 是 pi.cmd，必须经 cmd.exe（见 pi-spawn.mjs）。
    const spec = piSpawnSpec(PI_BIN, piArgs({ cwd: opts.cwd, noSession: true, model: opts.model, thinkingLevel: opts.thinkingLevel }));
    const child = spawn(spec.file, spec.args, {
      ...spec.options,
      cwd: opts.cwd ?? process.cwd(),
      // sudo bridge env 卫生：剥离继承的 bridge env 与子代理标记，一次性子进程不注入 bridge。
      env: { ...stripBridgeEnv(process.env), PI_HUB: "1" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buf = "";
    const decoder = new StringDecoder("utf8");
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChildTree(child, { force: true });
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => done(new Error(`pi rpc timeout: ${type}`)), timeoutMs);
    /**
     * 写一行到子进程 stdin，失败只判本次调用失败（→ 上层 5xx）。
     * 裸 write 在子进程已退出 / spawn 失败时只会得到 EPIPE，而 stdin 没有 error 监听
     * 就是未捕获异常 —— 实测 `PI_HUB_PI_BIN=/bin/true` 下一个 /v1/models 就能带走整个 hub。
     */
    const writeLine = (rec) => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) {
        done(new Error(`pi stdin is not writable (${type})`));
        return false;
      }
      try {
        stdin.write(`${JSON.stringify(rec)}\n`);
        return true;
      } catch (err) {
        done(new Error(`pi stdin write failed (${type}): ${err.message}`));
        return false;
      }
    };
    child.stdin.on("error", (err) => done(new Error(`pi stdin failed (${type}): ${err.message}`)));
    child.on("error", (err) => done(new Error(`spawn pi failed: ${err.message}`)));
    child.on("exit", (code) => {
      if (!settled) done(new Error(`pi exited (${code}) before answering ${type}`));
    });
    child.stdout.on("data", (chunk) => {
      // 多字节 UTF-8 字符可能跨 chunk 边界：按字节流累积解码，逐 chunk toString 会撕成 U+FFFD。
      buf += decoder.write(chunk);
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec.type === "extension_ui_request") {
          writeLine({ type: "extension_ui_response", id: rec.id, cancelled: true });
          continue;
        }
        if (rec.type === "response" && rec.command === type) {
          if (rec.success === false) done(new Error(rec.error ?? `${type} failed`));
          else done(null, rec.data ?? null);
          return;
        }
      }
    });
    writeLine({ id: "one", type, ...payload });
  });
}

let modelsCache;

// 只看元数据，目录内容和可用性仍由 Pi 判断。ino 覆盖编辑器的同名原子替换。
function catalogStamp() {
  try {
    return ["models.json", "auth.json"].map((name) => {
      const file = statSync(path.join(AGENT_DIR, name), { bigint: true, throwIfNoEntry: false });
      return file ? `${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}` : "-";
    }).join("|");
  } catch {
    return null; // 无法判断是否变化时不复用缓存，也不阻止 Pi 自行读取。
  }
}

/** 最多缓存 5 分钟。相同配置共享在途查询；配置变化后旧请求不得回填新缓存。 */
export async function listModels({ cwd, timeoutMs } = {}) {
  const stamp = catalogStamp();
  if (stamp !== null && modelsCache?.stamp === stamp && modelsCache.cwd === cwd &&
      Date.now() - modelsCache.at < 5 * 60 * 1000) {
    return modelsCache.request;
  }
  const request = readModels(cwd, timeoutMs);
  modelsCache = { at: Date.now(), stamp, cwd, request };
  try {
    return await request;
  } catch (err) {
    if (modelsCache?.request === request) modelsCache = null;
    throw err;
  }
}

async function readModels(cwd, timeoutMs) {
  const data = await rpcOnce("get_available_models", {}, { cwd, timeoutMs });
  return (data?.models ?? []).map((m) => ({
    provider: m.provider,
    id: m.id,
    name: m.name ?? m.id,
    contextWindow: m.contextWindow ?? null,
    reasoning: Boolean(m.reasoning),
    input: m.input ?? [],
    cost: m.cost ?? null,
    maxTokens: m.maxTokens ?? null,
  }));
}
