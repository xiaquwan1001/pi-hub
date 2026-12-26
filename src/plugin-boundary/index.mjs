/**
 * 插件边界唯一 barrel：hub↔插件所有接缝只从这里进出。
 *
 * - 语义导出：契约（`contracts.mjs`）、子进程 env（`env.mjs`）、两个 Unix socket 入口
 *   （`sudo-bridge.mjs` / `attach-relay.mjs`）、插件管理子进程（`ops.mjs`）、HTTP 薄适配（`http.mjs`）、
 *   共享 `HttpError`（`http-error.mjs`）。
 * - `createPluginBoundary(deps)`：核心组合根用（绑定核心 `describePlugins` / `handoff*` 依赖），
 *   返回 `{ pluginOps, http }`；边界自身不 import 业务核心模块。
 */
import { createPluginOps } from "./ops.mjs";
import { createPluginHttp } from "./http.mjs";

export * from "./contracts.mjs";
export * from "./env.mjs";
export * from "./sudo-bridge.mjs";
export * from "./attach-relay.mjs";
export * from "./ops.mjs";
export * from "./http.mjs";
export * from "./http-error.mjs";

/**
 * @param {{
 *   agentDir: string,
 *   piBin?: string,
 *   describePlugins?: () => object,
 *   pluginOptions?: object,
 *   handoffCapability?: () => object,
 *   submitHandoff?: (deps:object, input:object) => Promise<object>,
 *   handoffDeps?: object,
 *   log?: (...args:any[]) => void,
 *   onHandoffCreated?: (id:string) => void,
 * }} deps
 */
export function createPluginBoundary({
  agentDir,
  piBin,
  describePlugins,
  pluginOptions = {},
  handoffCapability,
  submitHandoff,
  handoffDeps,
  log = () => {},
  onHandoffCreated = null,
} = {}) {
  const pluginOps = createPluginOps({
    agentDir,
    piBin,
    describePlugins,
    ...pluginOptions,
  });
  const http = createPluginHttp({
    handoffCapability,
    submitHandoff,
    handoffDeps,
    pluginOps,
    describePlugins,
    log,
    onHandoffCreated,
  });
  return { pluginOps, http };
}
