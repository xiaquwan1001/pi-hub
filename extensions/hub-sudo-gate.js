/**
 * pi-hub sudo 降级扩展（sudo-bridge-r1 Lane 4，DESIGN §4）：
 * hub 会话的 sudo bridge 不可用（`PI_HUB_SUDO_BRIDGE=gate`：`PI_HUB_SUDO_BRIDGE=off`、Windows、
 * socket 创建失败等）时，**隐藏** `sudo_exec`（模型工具表里看不到它）并保留 `tool_call` 硬拦截
 * 作为纵深兜底；`PI_HUB_SUDO_BRIDGE=active` 时原样放行（真正的人工门由 bridge confirm/password 承担）。
 *
 * 只影响 hub spawn 的会话（由 `liveSessionEnv` 写入 `PI_HUB_SUDO_BRIDGE` 标记）：
 * 桌面 TUI 不会经过 hub 的 `extensionPaths()`，因此不受影响。
 * 未设置/未知标记一律按 gate 处理（fail-closed：宁可隐藏，不让模型误以为可以绕路执行）。
 */

/** tool_call 拦截文案：`[human-gate]` 是 y700 审计建议的显式人工门标记，必须保留。 */
export const SUDO_GATE_REASON =
  "[human-gate] sudo_exec 在 hub 会话需要客户端支持 bridge 确认/密码输入（当前不可用）；立即停止并上报用户，不要用旧镜像/旧产物/降级通道绕过。";

/** 仅显式 `active` 放行；其余（含未设置）走 gate 降级。 */
export function isSudoBridgeActive(env = process.env) {
  return String(env?.PI_HUB_SUDO_BRIDGE ?? "").trim().toLowerCase() === "active";
}

/**
 * @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi
 */
export default function (pi) {
  if (isSudoBridgeActive()) return;
  pi.on("session_start", () => {
    const active = pi.getActiveTools();
    if (!Array.isArray(active) || !active.includes("sudo_exec")) return;
    pi.setActiveTools(active.filter((name) => name !== "sudo_exec"));
  });
  // 纵深兜底：即使其它插件/嵌套调用绕过 hide 再次触发 sudo_exec，也在执行前拦下。
  pi.on("tool_call", (event) => {
    if (event?.toolName !== "sudo_exec") return undefined;
    return { block: true, reason: SUDO_GATE_REASON };
  });
}
