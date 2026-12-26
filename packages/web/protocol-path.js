// 契约端点路径拼装（手写，非生成物）。
// 端点表来自同目录生成物 `protocol.generated.js`（真源 `packages/protocol/endpoints.json`），
// 调用点不再手写 `/v1/...` 字面量：`endpointPath("session-model", { id })`。
// 查询串仍由调用点显式拼在路径后（`+ "?..."`）；本模块只管 path 模板与占位符。

import { ENDPOINTS } from "./protocol.generated.js";
import { t } from "./i18n.js";

/** path 模板里的 `:name` 占位符名（按模板顺序）。 */
function placeholdersOf(path) {
  return path
    .split("/")
    .filter((seg) => seg.startsWith(":"))
    .map((seg) => seg.slice(1));
}

/**
 * 端点 id + 占位参数 ⇒ `/v1/...` 路径。
 * 未知 id / 缺占位参数 / 多余参数一律 `throw RangeError`（消息带 id 或参数名，便于调用方定位）；
 * 占位值做 `encodeURIComponent`（与 `packages/protocol/index.mjs#endpointPath` 同口径）。
 */
export function endpointPath(id, params = {}) {
  const ep = Object.prototype.hasOwnProperty.call(ENDPOINTS, id) ? ENDPOINTS[id] : null;
  if (!ep) throw new RangeError(t("dev.protocolPath.unknownId", { id: JSON.stringify(id) }));
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new RangeError(t("dev.protocolPath.badParams", { id: JSON.stringify(id) }));
  }
  const names = placeholdersOf(ep.path);
  const missing = names.filter((n) => params[n] === undefined || params[n] === null || params[n] === "");
  if (missing.length) {
    throw new RangeError(
      t("dev.protocolPath.missingParams", { id, missing: missing.join(", "), path: ep.path, names: names.join(", ") }),
    );
  }
  const extra = Object.keys(params).filter((k) => !names.includes(k));
  if (extra.length) {
    throw new RangeError(
      t("dev.protocolPath.extraParams", { id, extra: extra.join(", "), path: ep.path, names: names.join(", ") || t("dev.protocolPath.none") }),
    );
  }
  return ep.path
    .split("/")
    .map((seg) => (seg.startsWith(":") ? encodeURIComponent(String(params[seg.slice(1)])) : seg))
    .join("/");
}
