/**
 * 子进程插件 env 唯一组装出口（hub 拉起 pi 时注入的 hub↔插件环境面）。
 *
 * 负责：
 *   - `PI_HUB=1` / `PI_HUB_BOOT=1` / `PI_HUB_URL` / `PI_HUB_TOKEN` 的按需注入；
 *   - 继承 env 卫生：无条件剥离历史 bridge/子代理 wire 标记，避免宿主进程被污染时带进子进程。
 *
 * 仅显式开启的 live 子进程可带由本次 spawn 创建的本机交互通道；不继承任何宿主通道。
 * 纯函数，不改入参 base / process.env；业务状态（boot/token/url）由调用方传入。
 */

/** 必须从子进程 env 无条件剥离的历史 bridge/子代理标记（仅卫生，不再注入）。 */
const BRIDGE_ENV_KEYS = [
  "PI_ARCHIMEDES_BRIDGE",
  "PI_ARCHIMEDES_BRIDGE_SOCKET",
  "PI_ARCHIMEDES_BRIDGE_SESSION",
  "PI_ARCHIMEDES_BRIDGE_SERVER_PID",
  "PI_SUBAGENT_SOCKET",
  "PI_HUB_SUDO_BRIDGE",
  "PI_HUB_REMOTE_SUDO",
  "PI_HUB_REMOTE_SUDO_COMMANDS",
  "PI_HUB_APPROVAL_SOCKET",
];

/** 返回新对象：删除历史 bridge/子代理 wire env，不改入参。 */
export function stripBridgeEnv(env) {
  const out = { ...(env ?? {}) };
  for (const key of BRIDGE_ENV_KEYS) delete out[key];
  return out;
}

/**
 * hub 拉起 pi 子进程时的 env 组装（纯函数，便于单测）。
 * @param {{boot?:boolean, token?:string, url?:string, approval?:object}} [spec]
 * @param {object} [base]
 */
export function liveSessionEnv({ boot, token, url, approval } = {}, base = process.env) {
  const env = stripBridgeEnv(base);
  if (approval) env.PI_HUB_APPROVAL_SOCKET = approval.path;
  env.PI_HUB = "1";
  if (boot === true) env.PI_HUB_BOOT = "1";
  // hub 自己的 base URL：插件靠它找 HTTP 端点，不用去猜 listen.json。
  // 只认显式传入的值（serve 用真实绑定地址算好再传），不在这里读配置猜。
  if (typeof url === "string" && /^https?:\/\//.test(url)) env.PI_HUB_URL = url;
  // 窄令牌（`src/session-token.mjs`）：只够调白名单内的通用会话窄口（探活/建会话/prompt/abort/lease）。
  // 主令牌不注入：插件要更高的权限得显式读 `~/.config/pi-hub/token`（那是它自己的选择）。
  if (typeof token === "string" && token) env.PI_HUB_TOKEN = token;
  return env;
}
