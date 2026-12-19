/**
 * 独立运维控制权限域（Q1 裁定，DESIGN §3.3.0）—— Phase 1 最小可验口径。
 *
 * 为什么单独成模块：Q1 把控制权限拆成**独立插件/模块**，只在服务器侧特权操作路由上活动；
 * 普通会话/聊天路由（prompt/abort/lease/…）不经过它。它不是全局中间件：没有被特权路由询问时
 * 不影响现有鉴权链。
 *
 * 角色与来源（DESIGN §3.3）：
 *   - operator：primary token、device token，或**已配对式一次授权并默认信任的 web 客户端**；可写。
 *   - viewer：web cookie；默认**不能**读 `/v1/admin/*`（Q6）；主机侧开关 `readOnlyAdmin` 开启后
 *     仅只读 GET 放行，写仍拒（`operator_required`）；`logTail`/`updateHint` 恒限 operator。
 *
 * 授权记录 `ops-auth.json`（类似 `devices.json`；0600）：`{version:1, readOnlyAdmin:boolean,
 * clients:{<clientKey>:{authorizedAt, revokedAt}}}`；`clientKey = sha256(cookie 会话值)`
 * （只存哈希，不落 cookie 原文；hub 重启 = 浏览器会话需重登，clientKey 自然作废）。
 * 撤销（`revokedAt` 非空）或关闭开关后**立即**回到 403（每次现读文件，不做进程内缓存）。
 *
 * Phase 2 补齐项（不在本轮）：`POST /v1/web/ops-authorize {code}` 一次性授权码消费端点、
 * 主机侧短时授权码生成/展示（CLI/`pi-hub web`）、面板撤销入口（DESIGN §3.2.2 / §3.3.3）。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

/** 授权记录文件名（与 `devices.json` / `settings.json` 同目录 = CONFIG_DIR）。 */
export const OPS_AUTH_FILE = "ops-auth.json";
export const OPS_AUTH_VERSION = 1;

export function opsAuthFile(configDir) {
  return path.join(configDir, OPS_AUTH_FILE);
}

/** `clientKey` = sha256(cookie 会话值)：与 `web-auth.mjs` 台账 key 同算法，但只用于对账授权记录。 */
export function opsClientKeyOfCookie(cookieValue) {
  if (typeof cookieValue !== "string" || !cookieValue) return null;
  return createHash("sha256").update(cookieValue).digest("hex");
}

/**
 * 读 `ops-auth.json`（坏文件/缺失一律按「未授权 + 开关关」降级，绝不因坏配置放宽权限）。
 * @param {string} configDir
 * @returns {{version:number, readOnlyAdmin:boolean, clients:Record<string,{authorizedAt:string|null, revokedAt:string|null}>, error:string|null}}
 */
export function readOpsAuth(configDir) {
  const empty = { version: OPS_AUTH_VERSION, readOnlyAdmin: false, clients: {}, error: null };
  let text;
  try {
    text = fs.readFileSync(opsAuthFile(configDir), "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") empty.error = `读不了 ${OPS_AUTH_FILE}：${err.message}`;
    return empty;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    empty.error = `${OPS_AUTH_FILE} 不是合法 JSON（${err.message}），按未授权处理`;
    return empty;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    empty.error = `${OPS_AUTH_FILE} 顶层必须是对象，按未授权处理`;
    return empty;
  }
  const clients = {};
  const rawClients = parsed.clients && typeof parsed.clients === "object" && !Array.isArray(parsed.clients) ? parsed.clients : {};
  for (const [key, rec] of Object.entries(rawClients)) {
    if (!key || !rec || typeof rec !== "object") continue;
    clients[key] = {
      authorizedAt: typeof rec.authorizedAt === "string" ? rec.authorizedAt : null,
      revokedAt: typeof rec.revokedAt === "string" && rec.revokedAt ? rec.revokedAt : null,
    };
  }
  return {
    version: OPS_AUTH_VERSION,
    readOnlyAdmin: parsed.readOnlyAdmin === true,
    clients,
    error: null,
  };
}

/**
 * 该请求身份是不是 operator（可写）。
 * - 主令牌 / 设备令牌（`tokenIdentity`）恒为 operator（现状不变）；
 * - cookie 只有在 `ops-auth.json` 里有**未撤销**的 clientKey 授权记录时才是 operator（默认不信任）。
 * @param {{configDir:string, auth?:object, cookieValue?:string|null}} input
 */
export function isOpsOperator({ configDir, auth = null, cookieValue = null } = {}) {
  if (auth?.primary === true || auth?.device) return true;
  if (auth?.via !== "cookie") return false;
  const key = opsClientKeyOfCookie(cookieValue);
  if (!key) return false;
  const rec = readOpsAuth(configDir).clients[key];
  return Boolean(rec && !rec.revokedAt);
}

/**
 * `/v1/admin/*` 只读 GET 的放行判定（Q6）：operator 恒放行；cookie 仅当主机侧开关
 * `readOnlyAdmin === true`（或该 cookie 已是授权 operator）时放行**只读**。
 * 开关默认关；关闭/撤销后立即回到 403。
 */
export function isOpsReadOnlyAdminOpen({ configDir, auth = null, cookieValue = null } = {}) {
  if (isOpsOperator({ configDir, auth, cookieValue })) return true;
  if (auth?.via !== "cookie") return false;
  return readOpsAuth(configDir).readOnlyAdmin === true;
}
