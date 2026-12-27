/**
 * 插件面 HTTP 入口薄适配：`GET /v1/plugins` 只读清单与 `/v1/health` 的插件相关字段。
 *
 * 去插件化后本模块不再承载 per-plugin HTTP 能力（handoff / plugins 搜索安装卸载 / boot 面板
 * 路由均已退场，契约条目按 legacy 保留）。只做「核心 `describePlugins` → 只读清单响应」的薄映射；
 * 路由注册与鉴权/CSRF 仍由 `server.mjs` 负责，边界不反向 import 业务核心。
 */
import { pluginsUnavailableError } from "./http-error.mjs";

/**
 * @param {{
 *   describePlugins?: () => object,
 * }} deps
 */
export function createPluginHttp({ describePlugins = null } = {}) {
  return {
    plugins: {
      /** `GET /v1/plugins`：主机已安装 pi 资源只读清单（核心 `describePlugins()` 注入）。 */
      manifest() {
        if (typeof describePlugins !== "function") throw pluginsUnavailableError("plugin manifest unavailable");
        return describePlugins();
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
