/**
 * 开机名单/开机收件箱配置（T9 起**薄调用插件 contract**）。
 *
 * 归属：boot 面板/开机名单/开机指令语义属 `pi-auto-boot` 插件；T9 已把读写/路径闸/校验语义
 * 迁到插件 `pi-auto-boot/contract`（纯 Node 出口，`pi-auto-boot@0.2.0` 起），hub 侧这里只做：
 *   - 经 `plugin-boundary/contracts.mjs` 加载插件 contract（唯一接缝，不在核心直接 require 插件包）；
 *   - 把插件抛出的同形 `HttpError(status, message, code)` 映射回 hub `registry.mjs#HttpError`
 *     （保住路由层 `instanceof HttpError` 错误体与既有错误码）；
 *   - 缺失 contract 时明确报错（映射既有 `boot_read_failed`/`boot_write_failed`，不静默伪造成功）。
 *
 * 鉴权与 CSRF 在路由层（server.mjs）：这些函数不做 auth 判定，只转发文件/路径安全逻辑。
 * 协议端点（`ops-boot-list-get/put`、`workspaces-boot-inbox-get/put`）在 `protocolVersion=1`
 * 内先标 `legacy` 保留一个发布周期（见 `docs/PLUGIN-BRIDGE.md` §6 与 `docs/PROTOCOL.md`）。
 */
import { HttpError } from "./registry.mjs";
import { BOOT_CONTRACT_SPEC, requireBootContract } from "./plugin-boundary/contracts.mjs";

export { BOOT_CONTRACT_SPEC };

/**
 * boot 读写/校验的既有错误码表（T9 起由插件 `pi-auto-boot/contract` 抛出，经 `asHubError`
 * 原样映射成 hub `HttpError`；此表同时供协议门核对「契约声明的 boot 错误码仍被 hub 消费面承接」，
 * 不新增/不改名错误码，legacy 端点保留一个发布周期）。
 */
export const BOOT_ERROR_CODE_TABLE = Object.freeze([
  [400, "boot-list/aliases content is invalid", "invalid_boot_content"],
  [404, "workspace not in known workspaces", "workspace_not_found"],
  [500, "boot config read failed", "boot_read_failed"],
  [500, "boot config write failed", "boot_write_failed"],
  [200, "boot validator unavailable", "boot_validator_unavailable"],
]);

function bootMeta() {
  try {
    return requireBootContract();
  } catch {
    return null;
  }
}

const boot = bootMeta();
export const BOOT_LIST_MAX_BYTES = boot?.BOOT_LIST_MAX_BYTES ?? 65_536;
export const BOOT_SESSIONS_MAX_BYTES = boot?.BOOT_SESSIONS_MAX_BYTES ?? 262_144;
export const BOOT_INBOX_MAX_BYTES = boot?.BOOT_INBOX_MAX_BYTES ?? 262_144;
export const BOOT_INBOX_STALE_MS = boot?.BOOT_INBOX_STALE_MS ?? 24 * 60 * 60 * 1000;

function bootContract(errorCode) {
  try {
    return requireBootContract();
  } catch (err) {
    throw new HttpError(500, err?.message ?? `pi-auto-boot/contract 不可用（${BOOT_CONTRACT_SPEC}）`, errorCode);
  }
}

function asHubError(err) {
  if (err instanceof HttpError) return err;
  if (err && typeof err === "object" && Number.isInteger(err.status) && typeof err.code === "string") {
    return new HttpError(err.status, err.message ?? String(err), err.code);
  }
  return err;
}

/** 只读 `boot-sessions.json` 的 `sessions[].cwd` 字符串（已知工作区来源之一）。 */
export function readBootSessionsCwds(opts = {}) {
  const contract = bootContract("boot_read_failed");
  try {
    return contract.readBootSessionsCwds(opts);
  } catch (err) {
    throw asHubError(err);
  }
}

/** 直接跑一次名单/别名校验（薄转发插件 contract，不写真实文件）。 */
export async function validateBootList(opts = {}) {
  const contract = bootContract("boot_read_failed");
  try {
    return await contract.validateBootList(opts);
  } catch (err) {
    throw asHubError(err);
  }
}

/** GET /v1/ops/boot-list：固定三文件读数 + 当前名单/别名校验结果（外部校验器不可用诚实降级）。 */
export async function readBootList(opts = {}) {
  const contract = bootContract("boot_read_failed");
  try {
    return await contract.readBootList(opts);
  } catch (err) {
    throw asHubError(err);
  }
}

/** PUT /v1/ops/boot-list：{listContent?, aliasesContent?, validateOnly?} 读写/试算（语义在插件 contract）。 */
export async function saveBootList(opts = {}) {
  const contract = bootContract("boot_write_failed");
  try {
    return await contract.saveBootList(opts);
  } catch (err) {
    throw asHubError(err);
  }
}

/** GET /v1/workspaces/boot-inbox?cwd=...：开机指令 INBOX/pointers 只读视图。 */
export async function readBootInbox(opts = {}) {
  const contract = bootContract("boot_read_failed");
  try {
    return await contract.readBootInbox(opts);
  } catch (err) {
    throw asHubError(err);
  }
}

/** PUT /v1/workspaces/boot-inbox?cwd=...：写 INBOX.md（语义/路径闸/陈旧判定在插件 contract）。 */
export async function saveBootInbox(opts = {}) {
  const contract = bootContract("boot_write_failed");
  try {
    return await contract.saveBootInbox(opts);
  } catch (err) {
    throw asHubError(err);
  }
}
