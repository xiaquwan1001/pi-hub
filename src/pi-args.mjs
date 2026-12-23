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
 *
 * per-session（`POST /v1/sessions {extensions:"all"|"none"}`）只覆盖本次 spawn：`"none"` = `--no-extensions`
 * 但仍加载 hub 自带 `hub-tree`/`hub-sudo-gate`（见 `extensionPlan({session})`）；缺省不传保持上面的 env 口径。
 */
export const OFF_VALUES = Object.freeze(["off", "none"]);
/** `POST /v1/sessions` 可按会话请求的扩展模式（additive；省略 = 走进程 env `PI_HUB_EXTENSIONS`）。 */
export const SESSION_EXTENSIONS = Object.freeze(["all", "none"]);

/** 是否合法的 per-session 扩展请求值（严格 `"all"`/`"none"`，不做 trim/大小写宽容）。 */
export function isSessionExtensions(value) {
  return value === "all" || value === "none";
}

/**
 * 当前 spawn 的扩展加载计划（唯一真源：`piArgs` / `extensionPaths` / 会话回显共用一份）。
 *
 * `session` = per-session 请求（`"all"` / `"none"`，其余/缺省 = 走 env）：
 * - `"none"`：不加载用户/自动发现扩展（`--no-extensions`），但**仍加载 hub 自带**的
 *   `hub-tree` 与 `hub-sudo-gate`（`/tree <entryId>` 与 sudo 降级门在 none 下仍可用）；
 * - `"all"`：与 env 默认 `all` 同口径（不加 `--no-extensions`，显式 `-e` 命中项作补充）。
 *
 * env 口径（`PI_HUB_EXTENSIONS` 未传 per-session 时保持旧行为）：
 * - `all`（默认）：不加 `--no-extensions`，`-e` 列出 `better-custom-provider` + hub 两个自带扩展；
 * - `explicit`：`--no-extensions` + 配置路径逐个 `-e`（末尾补缺的 hub 自带扩展）；
 * - `none`（`off`/`none`/空串）：只传 `--no-extensions`，不加载任何扩展（含 hub 自带；旧行为一行回退）。
 * @param {{session?: "all"|"none"|null, env?: Record<string,string|undefined>}} [opts]
 * @returns {{mode: "all"|"explicit"|"none", extensions: string[], hubExtensions: boolean}}
 */
export function extensionPlan({ session = null, env = process.env } = {}) {
  const hubExtensions = [HUB_TREE_EXTENSION, HUB_SUDO_GATE_EXTENSION].filter(existsFile);
  const loadsHubExtensions = (extensions) => hubExtensions.length > 0 && hubExtensions.every((p) => extensions.includes(p));
  const appendHub = (extensions) => [...extensions, ...hubExtensions.filter((p) => !extensions.includes(p))];
  const allCandidates = () =>
    [
      path.join(AGENT_DIR, "npm", "node_modules", "better-custom-provider", "index.ts"),
      HUB_TREE_EXTENSION,
      HUB_SUDO_GATE_EXTENSION,
    ].filter(existsFile);

  if (session === "none") {
    return { mode: "none", extensions: hubExtensions, hubExtensions: loadsHubExtensions(hubExtensions) };
  }
  if (session === "all") {
    const extensions = allCandidates();
    return { mode: "all", extensions, hubExtensions: loadsHubExtensions(extensions) };
  }

  const raw = env.PI_HUB_EXTENSIONS;
  let mode = "all";
  if (raw !== undefined) {
    const text = String(raw).trim().toLowerCase();
    mode = text === "" || OFF_VALUES.includes(text) ? "none" : "explicit";
  }
  if (mode === "none") return { mode, extensions: [], hubExtensions: false };
  if (mode === "explicit") {
    const configured = String(env.PI_HUB_EXTENSIONS ?? "")
      .split(":")
      .map((s) => s.trim())
      .filter(Boolean);
    const extensions = appendHub(configured);
    return { mode, extensions, hubExtensions: loadsHubExtensions(extensions) };
  }
  const extensions = allCandidates();
  return { mode: "all", extensions, hubExtensions: loadsHubExtensions(extensions) };
}

/** 进程默认（env）扩展模式：`all` | `explicit` | `none`。 */
export function extensionsMode(env = process.env) {
  return extensionPlan({ env }).mode;
}

/** 进程默认（env）显式 `-e` 路径列表（per-session 覆盖见 `extensionPlan({session})`）。 */
export function extensionPaths(env = process.env) {
  return extensionPlan({ env }).extensions;
}

function existsFile(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/**
 * @param {{cwd?:string, sessionId?:string, name?:string|null, model?:string|null, noSession?:boolean,
 *          extensions?:"all"|"none"|null}} opts
 *   `extensions` = per-session 扩展请求（additive；省略/null = 走 env `PI_HUB_EXTENSIONS`）。
 * @returns {string[]}
 */
export function piArgs(opts = {}) {
  const plan = extensionPlan({ session: isSessionExtensions(opts.extensions) ? opts.extensions : null });
  const args = ["--mode", "rpc"];
  if (plan.mode !== "all") args.push("--no-extensions");
  for (const ext of plan.extensions) args.push("-e", ext);
  if (opts.noSession) args.push("--no-session");
  // 不给 --session-dir：默认目录会按 cwd 分到 --<path>-- 子目录，与桌面 TUI 共用同一批会话。
  // 显式传 --session-dir 会让 pi 把会话文件平铺在根目录（实测），手机与桌面就不共享了。
  if (opts.sessionId) args.push("--session-id", opts.sessionId);
  if (opts.name) args.push("--name", opts.name);
  if (opts.model) args.push("--model", opts.model);
  return args;
}

export { PI_BIN };
