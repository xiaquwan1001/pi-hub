/**
 * 插件边界唯一 barrel：hub↔插件所有接缝只从这里进出。
 *
 * - 语义导出：契约（`contracts.mjs`）、子进程 env（`env.mjs`）、attach live-relay Unix socket 入口
 *   （`attach-relay.mjs`）、HTTP 只读清单/health 薄适配（`http.mjs`）、共享 `HttpError`（`http-error.mjs`）、
 *   子代理私有格式只读解码（`subagent-runs-compat.mjs`）与引导命令编码（`subagent-steer-compat.mjs`）、
 *   rewind 哨兵编解码（`rewind-pin.mjs`）。
 * - `createPluginBoundary(deps)`：核心组合根用（绑定核心 `describePlugins` 依赖），
 *   返回 `{ http }`；边界自身不 import 业务核心模块。
 */
import { createPluginHttp } from "./http.mjs";

export * from "./contracts.mjs";
export * from "./env.mjs";
export { openApprovalChannel } from "./approval.mjs";
export * from "./rewind-pin.mjs";
export * from "./subagent-runs-compat.mjs";
export { encodeSubagentSteer } from "./subagent-steer-compat.mjs";
export { backgroundSignal, BACKGROUND_LEASE_MS } from "./session-liveness.mjs";
export * from "./attach-relay.mjs";
export * from "./http.mjs";
export * from "./http-error.mjs";

/**
 * @param {{
 *   describePlugins?: () => object,
 * }} deps
 */
export function createPluginBoundary({ describePlugins } = {}) {
  const http = createPluginHttp({ describePlugins });
  return { http };
}
