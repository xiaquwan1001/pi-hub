import { spawn } from "node:child_process";
import { PI_BIN } from "./config.mjs";
import { piArgs } from "./pi-args.mjs";

/**
 * 一次性 pi RPC 调用（用于取模型表等不属于某会话的信息）。
 * @param {string} type
 * @param {Record<string, unknown>} [payload]
 * @param {{cwd?:string, timeoutMs?:number}} [opts]
 */
export function rpcOnce(type, payload = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 20000;
  return new Promise((resolve, reject) => {
    const child = spawn(PI_BIN, piArgs({ noSession: true }), {
      cwd: opts.cwd ?? process.cwd(),
      env: { ...process.env, PI_HUB: "1" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buf = "";
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => done(new Error(`pi rpc timeout: ${type}`)), timeoutMs);
    child.on("error", (err) => done(new Error(`spawn pi failed: ${err.message}`)));
    child.on("exit", (code) => {
      if (!settled) done(new Error(`pi exited (${code}) before answering ${type}`));
    });
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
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
          child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: rec.id, cancelled: true })}\n`);
          continue;
        }
        if (rec.type === "response" && rec.command === type) {
          if (rec.success === false) done(new Error(rec.error ?? `${type} failed`));
          else done(null, rec.data ?? null);
          return;
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ id: "one", type, ...payload })}\n`);
  });
}

let modelsCache = { at: 0, value: null };

/** 缓存 5 分钟的可选模型列表。 */
export async function listModels({ cwd } = {}) {
  if (Date.now() - modelsCache.at < 5 * 60 * 1000 && modelsCache.value) return modelsCache.value;
  const data = await rpcOnce("get_available_models", {}, { cwd });
  const models = (data?.models ?? []).map((m) => ({
    provider: m.provider,
    id: m.id,
    name: m.name ?? m.id,
    contextWindow: m.contextWindow ?? null,
    reasoning: Boolean(m.reasoning),
    input: m.input ?? [],
    cost: m.cost ?? null,
    maxTokens: m.maxTokens ?? null,
  }));
  modelsCache = { at: Date.now(), value: models };
  return models;
}