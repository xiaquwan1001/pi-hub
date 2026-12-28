// hub 配置目录唯一解析口径（与 pi-plugins `pi-hub-client#hubConfigDir` 对齐，2026-12-18 协商）：
//   PI_HUB_CONFIG_DIR（trim 后非空）> env.HOME（trim 后非空）> os.homedir()，再拼 `.config/pi-hub`。
// 以前 listen.mjs / settings.mjs / config.mjs 各算一份且不 trim、不认 env.HOME，
// 导致 hub 与 `pi-hub status` 在空串/带空白/自定义 HOME 的 env 下可能指向不同目录。
import os from "node:os";
import path from "node:path";

/** 会话库、owner 指针与插件契约共用同一个 Pi 个人目录。 */
export function resolveAgentDir(env = process.env) {
  return env.PI_HUB_AGENT_DIR || env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function resolveConfigDir(env = process.env) {
  const explicit = typeof env.PI_HUB_CONFIG_DIR === "string" ? env.PI_HUB_CONFIG_DIR.trim() : "";
  if (explicit) return explicit;
  const home = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : os.homedir();
  return path.join(home, ".config", "pi-hub");
}
