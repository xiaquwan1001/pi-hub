import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_DIR, PI_BIN } from "./config.mjs";

/**
 * hub 自带的 pi 扩展（`extensions/hub-tree.js`）：注册 `/hub-rewind <entryId>`，
 * 供服务端 `/tree <entryId>` 通过扩展命令通道做同会话原地换叶（pi RPC 没有 navigate_tree）。
 * 路径按本模块位置解析（不依赖 cwd / npm 安装形态的 AGENT_DIR）。
 */
export const HUB_TREE_EXTENSION = fileURLToPath(new URL("../extensions/hub-tree.js", import.meta.url));
/**
 * hub 自带的 sudo 降级扩展（sudo-bridge-r1 Lane4）：bridge 不可用时 hide+block `sudo_exec`。
 */
export const HUB_SUDO_GATE_EXTENSION = fileURLToPath(new URL("../extensions/hub-sudo-gate.js", import.meta.url));

/**
 * hub 启动 pi 时的扩展加载口径（PLAN auth-simple §3 / C3）。
 *
 * 默认 **不再** 传 `--no-extensions`：pi 按自己的规则发现 `~/.pi/agent/extensions/*`、
 * settings 里 `pi install` 的包、npm/local-packages。手机上触发的会话因此能用桌面扩展
 * 注册的 slash 命令/工具。
 *
 * 三种模式（`extensionsMode()`）：
 * - `all`（默认）：不加 `--no-extensions`；`extensionPaths()` 命中的显式 `-e` 仍作为补充列表
 *   （`better-custom-provider` 注册本机自定义 provider，缺了 `--model custom.*` 会报 Model not found）。
 * - `explicit`（`PI_HUB_EXTENSIONS=/path/a.ts:/path/b.ts`）：`--no-extensions` + 每个路径一个 `-e`（旧白名单语义），
 *   末尾仍追加 hub 自带的会话树扩展（`/tree <entryId>` 的 `/hub-rewind` 通道）。
 * - `none`（`PI_HUB_EXTENSIONS=off` / `none` / 空串）：只传 `--no-extensions`，不加载任何扩展（旧行为一行回退）。
 */
export const OFF_VALUES = Object.freeze(["off", "none"]);

/** 当前生效的扩展模式：`all` | `explicit` | `none`。 */
export function extensionsMode(env = process.env) {
  const raw = env.PI_HUB_EXTENSIONS;
  if (raw === undefined) return "all";
  const text = String(raw).trim().toLowerCase();
  if (text === "" || OFF_VALUES.includes(text)) return "none";
  return "explicit";
}

/**
 * hub 启动 pi 时要显式加载的扩展路径。
 *
 * 显式配置（`PI_HUB_EXTENSIONS=a.ts:b.ts`）逐字使用后追加 hub 自带的会话树扩展；
 * `off`/`none`/空串返回空；默认探测 `better-custom-provider`（自定义 provider 必需）+ 会话树扩展。
 */
export function extensionPaths(env = process.env) {
  const mode = extensionsMode(env);
  if (mode === "none") return [];
  const hubExtensions = [HUB_TREE_EXTENSION, HUB_SUDO_GATE_EXTENSION].filter(existsFile);
  if (mode === "explicit") {
    const configured = String(env.PI_HUB_EXTENSIONS ?? "")
      .split(":")
      .map((s) => s.trim())
      .filter(Boolean);
    const missing = hubExtensions.filter((p) => !configured.includes(p));
    return [...configured, ...missing];
  }
  const candidates = [
    path.join(AGENT_DIR, "npm", "node_modules", "better-custom-provider", "index.ts"),
    HUB_TREE_EXTENSION,
    HUB_SUDO_GATE_EXTENSION,
  ];
  return candidates.filter(existsFile);
}

function existsFile(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/**
 * @param {{cwd?:string, sessionId?:string, name?:string|null, model?:string|null, noSession?:boolean}} opts
 * @returns {string[]}
 */
export function piArgs(opts = {}) {
  const mode = extensionsMode();
  const args = ["--mode", "rpc"];
  if (mode !== "all") args.push("--no-extensions");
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
