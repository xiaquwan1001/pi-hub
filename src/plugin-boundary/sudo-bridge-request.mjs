/**
 * sudo-bridge `request` 帧的参数/绑定校验（纯逻辑，从 `sudo-bridge.mjs` 拆出保持单文件预算）。
 *
 * 绑定校验（§3.3 + USER-DECISIONS codemode 放宽）：活跃工具里必须恰有 1 个匹配 command/reason 的
 * `sudo_exec`；其余活跃工具只允许是该 `sudo_exec` 的 `codemode` 父调用（父 id 是子 id 的前缀
 * `<caller>/<n>`，且 tool.name === "codemode"）。bash/subagent/其它任何工具存在即拒。
 * 同时维护 confirm→password 顺序约束与单飞状态（`confirmedToolCalls` / `toolCallUsage` / `passwordPending`）。
 */
import { BRIDGE_MAX_PARAM_BYTES, BRIDGE_SUDO_METHODS } from "./sudo-bridge-protocol.mjs";

/**
 * @param {{
 *   frame: any,
 *   active: Map<string, {name:string, args?:any}>,
 *   confirmedToolCalls: Set<string>,
 *   toolCallUsage: Map<string, {confirm:boolean, password:boolean}>,
 *   passwordPending: string|null,
 * }} ctx
 * @returns {{error:string}|{requestId:any, method:"confirm"|"password", command:string, reason:string, toolCallId:string}}
 */
export function validateBridgeRequest({ frame, active, confirmedToolCalls, toolCallUsage, passwordPending }) {
  const requestId = frame?.id;
  const method = frame?.method;
  if (typeof method !== "string" || !BRIDGE_SUDO_METHODS.has(method)) {
    return { error: `unsupported method: ${typeof method === "string" ? method : String(method)}` };
  }
  const params = frame.params && typeof frame.params === "object" && !Array.isArray(frame.params) ? frame.params : null;
  if (!params || typeof params.command !== "string" || typeof params.reason !== "string") {
    return { error: "invalid bridge request params" };
  }
  const command = params.command.trim();
  const reason = params.reason.trim();
  if (!command) return { error: "empty command is not allowed" };
  if (Buffer.byteLength(params.command, "utf8") > BRIDGE_MAX_PARAM_BYTES || Buffer.byteLength(params.reason, "utf8") > BRIDGE_MAX_PARAM_BYTES) {
    return { error: "bridge request params too large" };
  }

  if (!(active instanceof Map) || active.size === 0) return { error: "no active sudo_exec tool call" };
  const entries = [...active.entries()];
  let matched = null;
  for (const [id, tool] of entries) {
    if (!tool || tool.name !== "sudo_exec") continue;
    const toolArgs = tool.args && typeof tool.args === "object" ? tool.args : {};
    const toolCommand = typeof toolArgs.command === "string" ? toolArgs.command.trim() : null;
    const toolReason = typeof toolArgs.reason === "string" ? toolArgs.reason.trim() : null;
    if (toolCommand !== command || toolReason !== reason) continue;
    if (matched) return { error: "ambiguous active sudo_exec tool calls" };
    matched = { toolCallId: id };
  }
  if (!matched) {
    const hasSudo = entries.some(([, tool]) => tool?.name === "sudo_exec");
    return { error: hasSudo ? "bridge request does not match active sudo_exec tool call" : "active tool is not sudo_exec" };
  }
  const { toolCallId } = matched;
  for (const [id, tool] of entries) {
    if (id === toolCallId) continue;
    const isCodemodeParent = tool?.name === "codemode" && toolCallId.startsWith(`${id}/`);
    if (!isCodemodeParent) return { error: "other active tool calls present" };
  }
  // 已结束工具的绑定状态清理（P2）：只保留仍在 activeTools 里的 toolCallId。
  for (const id of [...confirmedToolCalls]) if (!active.has(id)) confirmedToolCalls.delete(id);
  for (const id of [...toolCallUsage.keys()]) if (!active.has(id)) toolCallUsage.delete(id);

  const usage = toolCallUsage.get(toolCallId) ?? { confirm: false, password: false };
  if (method === "confirm") {
    if (usage.confirm) return { error: "confirm already requested for this tool call" };
  } else {
    if (usage.password) return { error: "password already requested for this tool call" };
    if (!confirmedToolCalls.has(toolCallId)) {
      return { error: "password requires a confirmed confirmation for this tool call" };
    }
    if (passwordPending) return { error: "another password request is already pending" };
  }
  usage[method] = true;
  toolCallUsage.set(toolCallId, usage);
  return { requestId, method, command: params.command, reason: params.reason, toolCallId };
}
