import fs from "node:fs";
import path from "node:path";
import { HOME, PI_BIN } from "./config.mjs";

/**
 * hub 启动 pi 时要显式加载的扩展。
 *
 * `--no-extensions` 会关掉全局扩展（loop/wechat/context-meter 等不该在手机上被触发），
 * 但自定义 provider（本机 custom.ustc-pool / custom.nexavlinks-com）也是由扩展
 * `better-custom-provider` 注册的 —— 不加载它，`--model custom.ustc-pool/ustc-dsf` 会报
 * "Model not found"（实测）。
 *
 * 覆盖：PI_HUB_EXTENSIONS=/path/a.ts:/path/b.ts（冒号分隔）。
 */
export function extensionPaths() {
  const fromEnv = process.env.PI_HUB_EXTENSIONS;
  if (fromEnv !== undefined) {
    return fromEnv
      .split(":")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const candidates = [
    path.join(HOME, ".pi", "agent", "npm", "node_modules", "better-custom-provider", "index.ts"),
  ];
  return candidates.filter((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

/**
 * @param {{cwd?:string, sessionId?:string, name?:string|null, model?:string|null, noSession?:boolean}} opts
 * @returns {string[]}
 */
export function piArgs(opts = {}) {
  const args = ["--mode", "rpc", "--no-extensions"];
  for (const ext of extensionPaths()) args.push("-e", ext);
  if (opts.noSession) args.push("--no-session");
  // 不给 --session-dir：默认目录会按 cwd 分到 --<path>-- 子目录，与桌面 TUI 共用同一批会话。
  // 显式传 --session-dir 会让 pi 把会话文件平铺在根目录（实测），手机与桌面就不共享了。
  if (opts.sessionId) args.push("--session-id", opts.sessionId);
  if (opts.name) args.push("--name", opts.name);
  if (opts.model) args.push("--model", opts.model);
  return args;
}

export { PI_BIN };