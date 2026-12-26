/**
 * 子进程插件 env 唯一组装出口（hub 拉起 pi 时注入的 hub↔插件环境面）。
 *
 * 负责：
 *   - `PI_HUB=1` / `PI_HUB_BOOT=1` / `PI_HUB_URL` / `PI_HUB_TOKEN` 的按需注入；
 *   - sudo bridge env 卫生：无条件剥离继承的 `PI_ARCHIMEDES_BRIDGE*` 与 `PI_SUBAGENT_SOCKET`，
 *     仅当本会话 bridge active 时叠加自己的 4 个 env；
 *   - `PI_HUB_SUDO_BRIDGE` 的 off/active/gate 三态口径（`sudoBridgeDisabled()` 供 spawn 前短路）。
 *
 * 纯函数，不改入参 base / process.env；业务状态（boot/token/url/bridge）由调用方传入。
 */

/** 必须从子进程 env 无条件剥离的 bridge/子代理标记（env 卫生 P1-2）。 */
const BRIDGE_ENV_KEYS = [
  "PI_ARCHIMEDES_BRIDGE",
  "PI_ARCHIMEDES_BRIDGE_SOCKET",
  "PI_ARCHIMEDES_BRIDGE_SESSION",
  "PI_ARCHIMEDES_BRIDGE_SERVER_PID",
  "PI_SUBAGENT_SOCKET",
];

/** 返回新对象：删除 4 个 `PI_ARCHIMEDES_BRIDGE*` 与 `PI_SUBAGENT_SOCKET`，不改入参。 */
export function stripBridgeEnv(env) {
  const out = { ...(env ?? {}) };
  for (const key of BRIDGE_ENV_KEYS) delete out[key];
  return out;
}

/** 本会话的 4 个 bridge env（仅 active 时叠加到子进程 env）。 */
export function bridgeEnvFor({ socketPath, token, pid } = {}) {
  return {
    PI_ARCHIMEDES_BRIDGE: "1",
    PI_ARCHIMEDES_BRIDGE_SOCKET: String(socketPath),
    PI_ARCHIMEDES_BRIDGE_SESSION: String(token),
    PI_ARCHIMEDES_BRIDGE_SERVER_PID: String(pid ?? process.pid),
  };
}

/** sudo bridge 是否被显式关闭（`PI_HUB_SUDO_BRIDGE=off`，大小写/空白无关）。 */
export function sudoBridgeDisabled(env = process.env) {
  return String(env?.PI_HUB_SUDO_BRIDGE ?? "").trim().toLowerCase() === "off";
}

/**
 * hub 拉起 pi 子进程时的 env 组装（纯函数，便于单测）。
 * @param {{boot?:boolean, token?:string, url?:string, bridge?:{active?:boolean, socketPath?:string, token?:string}|null}} [spec]
 * @param {object} [base]
 */
export function liveSessionEnv({ boot, token, url, bridge } = {}, base = process.env) {
  // sudo bridge env 卫生（P1-2）：无条件剥离继承的 bridge env，仅当本会话 bridge active 时叠加自己的 4 个 env；
  // 不改入参 base 与 process.env。
  const env = stripBridgeEnv(base);
  delete env.PI_HUB_SUDO_BRIDGE;
  env.PI_HUB = "1";
  if (boot === true) env.PI_HUB_BOOT = "1";
  // hub 自己的 base URL：插件（handoff provider 等）靠它找 `/v1/handoff`，不用去猜 listen.json。
  // 只认显式传入的值（serve 用真实绑定地址算好再传），不在这里读配置猜。
  if (typeof url === "string" && /^https?:\/\//.test(url)) env.PI_HUB_URL = url;
  // 窄令牌（`src/session-token.mjs`）：只够调 `/v1/handoff*` 与 prompt/abort/lease。
  // 主令牌不注入：插件要更高的权限得显式读 `~/.config/pi-hub/token`（那是它自己的选择）。
  if (typeof token === "string" && token) env.PI_HUB_TOKEN = token;
  const bridgeRequested = bridge !== undefined && bridge !== null;
  const sudoOff = sudoBridgeDisabled(base);
  const bridgeActive =
    !sudoOff &&
    bridge?.active === true &&
    typeof bridge.socketPath === "string" &&
    bridge.socketPath.length > 0 &&
    typeof bridge.token === "string" &&
    bridge.token.length > 0;
  if (bridgeActive) {
    Object.assign(env, bridgeEnvFor({ socketPath: bridge.socketPath, token: bridge.token, pid: process.pid }));
    env.PI_HUB_SUDO_BRIDGE = "active";
  } else if (bridgeRequested || sudoOff) {
    // 显式传了 bridge 但非 active / off：gate 降级，且一个 bridge env 都没有。
    env.PI_HUB_SUDO_BRIDGE = "gate";
  }
  return env;
}
