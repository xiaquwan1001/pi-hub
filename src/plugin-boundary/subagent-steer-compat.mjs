import { SUBAGENTS_STEER_COMMAND } from "./subagent-runs-compat.mjs";

/**
 * 只编码子代理引导命令。路由负责校验、首尾去空白和发送；这里不改写正文。
 * `--child` 的值由插件解析（workflow key、child run id 或 `step:<i>`）。
 * @param {{ runId: string, childId?: string, text: string }} input
 * @returns {string}
 */
export function encodeSubagentSteer({ runId, childId, text }) {
  const childArg = childId ? ` --child ${childId}` : "";
  return `/${SUBAGENTS_STEER_COMMAND} ${runId}${childArg} ${text}`;
}
