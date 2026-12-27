/**
 * 通用 HTTP 错误类型（边界内纯类型，无任何 import）。
 *
 * 放在插件边界内是为了让边界模块（`ops.mjs` / `http.mjs`）能抛与核心同身份的错误，而不必
 * 反向 import `../registry.mjs`（业务核心）；核心 `registry.mjs` 以 re-export 保持既有导出名与
 * `instanceof HttpError` 身份（core→boundary 单向纯类型依赖，无环）。
 */
export class HttpError extends Error {
  constructor(status, message, code = undefined, data = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    // 只增：可选的错误体结构化附加信息（如 queue_conflict 的 `data.current` 当前权威快照）。
    if (data !== undefined) this.data = data;
  }
}

/** 插件管理面/清单不可用的统一 503（错误码字面量留此，check-protocol 源码错误码抽取可见）。 */
export function pluginsUnavailableError(message = "plugin management is not available in hub (belongs to the pi plugin ecosystem)") {
  return new HttpError(503, message, "plugins_unavailable");
}
