/**
 * 插件面 HTTP 入口薄适配：`/v1/handoff`、`/v1/plugins*` 与 `/v1/health` 的插件相关字段。
 *
 * 只做「请求字段 → 核心调用 → 响应/错误映射」；业务规则仍在核心（`handoff.mjs`、`plugin-ops.mjs`
 * 迁入边界后的 `ops.mjs`、`server.mjs#describePlugins` 等），路由注册与鉴权/CSRF 仍由 `server.mjs` 负责。
 * 依赖通过 `deps` 注入，边界不反向 import 业务核心。
 */
import { pluginHttpError } from "./ops.mjs";

/** 插件管理请求体的统一字段校验：必须是 JSON 对象，否则 400 invalid_plugin_source。 */
function requireObjectBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw pluginHttpError(400, "body must be a JSON object", "invalid_plugin_source");
  }
  return body;
}

/**
 * @param {{
 *   handoffCapability?: () => object,
 *   submitHandoff?: (deps:object, input:object) => Promise<object>,
 *   handoffDeps?: object,
 *   pluginOps?: {search:Function, install:Function, remove:Function},
 *   describePlugins?: () => object,
 *   log?: (...args:any[]) => void,
 *   onHandoffCreated?: (id:string) => void,
 * }} deps
 */
export function createPluginHttp({
  handoffCapability = null,
  submitHandoff = null,
  handoffDeps = null,
  pluginOps = null,
  describePlugins = null,
  log = () => {},
  onHandoffCreated = null,
} = {}) {
  return {
    handoff: {
      /** `GET /v1/handoff`：交接能力（核心 `handoffCapability()` 原样透出）。 */
      capability() {
        if (typeof handoffCapability !== "function") throw pluginHttpError(503, "handoff capability unavailable", "handoff_unavailable");
        return handoffCapability();
      },
      /**
       * `POST /v1/handoff`：调用核心 `submitHandoff(deps, body)`，并映射 HTTP 状态
       * （首次 201 / 幂等重放 200）；首次成功通知 `onHandoffCreated(id)`（SSE 广播由核心层注入）。
       */
      async submit(body) {
        if (typeof submitHandoff !== "function") throw pluginHttpError(503, "handoff unavailable", "handoff_unavailable");
        const result = await submitHandoff(handoffDeps, body);
        if (!result?.dedupe && typeof onHandoffCreated === "function") onHandoffCreated(result?.id);
        return { status: result?.dedupe ? 200 : 201, body: result };
      },
    },
    plugins: {
      /** `GET /v1/plugins`：主机已安装 pi 资源只读清单（核心 `describePlugins()` 注入）。 */
      manifest() {
        if (typeof describePlugins !== "function") throw pluginHttpError(503, "plugin manifest unavailable", "plugins_unavailable");
        return describePlugins();
      },
      /** `GET /v1/plugins/search?q=`：query 归一/候选探测由 `pluginOps.search` 负责。 */
      async search(rawQuery) {
        if (!pluginOps) throw pluginHttpError(503, "plugin ops unavailable", "plugins_unavailable");
        const result = await pluginOps.search(rawQuery);
        log("plugin search", JSON.stringify(result.query), `results=${result.results.length}`);
        return result;
      },
      /** `POST /v1/plugins/install {source}`：先做请求体映射（非对象 → 400 invalid_plugin_source）。 */
      async install(body) {
        if (!pluginOps) throw pluginHttpError(503, "plugin ops unavailable", "plugins_unavailable");
        const result = await pluginOps.install(requireObjectBody(body).source);
        log("plugin install", result.source, result.action);
        return result;
      },
      /** `POST /v1/plugins/remove {source}`：同上（未安装 404 / 坏源 400 由 ops 映射）。 */
      async remove(body) {
        if (!pluginOps) throw pluginHttpError(503, "plugin ops unavailable", "plugins_unavailable");
        const result = await pluginOps.remove(requireObjectBody(body).source);
        log("plugin remove", result.source, result.action);
        return result;
      },
    },
    health: {
      /**
       * `/v1/health` 的插件相关能力/状态字段（只增不改旧键；`sessionLock` 仍固定 "owner"）。
       * @param {{autoStatus:string, parkedLive:number, waitingLive:number, liveByLiveness:object}} values
       */
      fields({ autoStatus, parkedLive, waitingLive, liveByLiveness } = {}) {
        return {
          parkedLive,
          waitingLive,
          liveByLiveness,
          autoStatus,
          sessionLock: "owner",
        };
      },
    },
  };
}
