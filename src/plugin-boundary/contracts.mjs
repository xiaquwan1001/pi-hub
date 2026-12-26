/**
 * 插件契约唯一加载/归一出口（hub↔插件接缝：契约包解析与状态诊断）。
 *
 * 这里只做「加载 + 版本门 + 状态」薄适配，不放业务规则（owner 判活/mode 翻译、auto 归一与
 * 回收判据仍在核心 `session-owner.mjs` / `auto-status.mjs`）。
 *
 * 契约包：
 *   - `pi-mailbox/contract`：静态 import（装不上即启动失败），原样透出 `mailboxRoot`/`writeMessage`；
 *   - `pi-session-integrity/core`：`createRequire` 解析；`CORE_API_VERSION` 必须等于 `REQUIRED_CORE_API`，
 *     否则 fail-open（core 不可用，核心退回 CLI/no-pointer 口径）；
 *   - `pi-auto-unattended/contract`：`createRequire` 解析；版本接受表与归一在 `auto-status.mjs`
 *     （它调用本模块的 `loadAutoContract`），坏 contract 一律 fail-open。
 */
import { createRequire } from "node:module";
import * as mailboxContract from "pi-mailbox/contract";

/** 信箱契约原样透出（identity：`mailboxRoot === contract.mailboxRoot`）。 */
export const mailboxRoot = mailboxContract.mailboxRoot;
export const writeMessage = mailboxContract.writeMessage;
export const MAILBOX_API_VERSION = mailboxContract.MAILBOX_API_VERSION;

/** 核心 `pi-session-integrity/core` 契约规格与版本。 */
const CORE_SPEC = "pi-session-integrity/core";
export const REQUIRED_CORE_API = 3;

/** `pi-auto-unattended/contract` 子路径规格（纯 Node 可 require 的 .mjs）。 */
export const AUTO_CONTRACT_SPEC = "pi-auto-unattended/contract";

const boundaryRequire = createRequire(import.meta.url);

/** 解析插件契约（供 `auto-status.mjs` 与诊断统一走这条 require）。 */
export function loadAutoContract(spec = AUTO_CONTRACT_SPEC) {
  return boundaryRequire(spec);
}

function resolveCore() {
  try {
    return { mod: boundaryRequire(CORE_SPEC), problem: "" };
  } catch (error) {
    return { mod: null, problem: `${error.code ?? "resolve-failed"}: ${error.message}` };
  }
}

const resolvedCore = resolveCore();
const core = resolvedCore.mod && resolvedCore.mod.CORE_API_VERSION === REQUIRED_CORE_API ? resolvedCore.mod : null;

/**
 * core 的可用性（`ok` / `api-mismatch(N)` / 解析错误码）：`doctor` 与测试用它一眼分清
 * 「协议没变」和「根本没装上」。
 */
export const CORE_STATUS = core
  ? "ok"
  : resolvedCore.mod
    ? `api-mismatch(${resolvedCore.mod.CORE_API_VERSION ?? "none"}, want ${REQUIRED_CORE_API})`
    : resolvedCore.problem;

/** 指针有效期（= core 的 `DEFAULT_TTL_MS`，3 个心跳周期）；core 不可用时为 0（本进程不判活）。 */
export const OWNER_TTL_MS = core ? core.DEFAULT_TTL_MS : 0;
/** 指针所在的状态目录名（来自 core 的 `STATE_DIRNAME`）；core 不可用时为 null。 */
export const STATE_DIRNAME = core ? core.STATE_DIRNAME : null;

/** core 不可用时的替身：算这类东西本来就要协议知识，明确报错比返回一个猜的路径好。 */
function unavailable(name) {
  return () => {
    throw new Error(`pi-session-integrity/core 不可用（${CORE_STATUS}）：算不出 ${name}`);
  };
}

// 导出面**就是插件的函数本身**（不是「算得一样」的副本）：identity 断言在测试里锁死。
export const canonicalSessionPath = core ? core.canonicalSessionPath : unavailable("canonicalSessionPath");
export const sessionKey = core ? core.sessionKey : unavailable("sessionKey");

export function hasIntegrityCore() {
  return core !== null;
}

export function coreOwnersDir({ agentDir }) {
  if (!core) return unavailable("ownersDir")();
  return core.ownersDir({ agentDir });
}

export function coreOwnerPath(file, { agentDir }) {
  if (!core) return unavailable("ownerPath")();
  return core.ownerPath(file, { agentDir });
}

export function coreProcStartTime(pid) {
  return core ? core.procStartTime(pid) : null;
}

export function coreOwnerAlive(owner, opts) {
  if (!core) return false;
  return core.ownerAlive(owner, opts);
}

/** core 的 `pidAlive`（锁残骸判定用）；不可用返回 null（调用方保守按「证不出死」处理）。 */
export function corePidAlive(pid, startTime) {
  if (!core || typeof core.pidAlive !== "function") return null;
  return core.pidAlive(pid, startTime);
}

function autoModuleStatus() {
  try {
    const mod = boundaryRequire(AUTO_CONTRACT_SPEC);
    const version = mod?.AUTO_API_VERSION ?? mod?.AUTO_CONTRACT_VERSION ?? mod?.CONTRACT_VERSION ?? "none";
    return `ok(v${version})`;
  } catch (error) {
    return `${error.code ?? "resolve-failed"}: ${error.message}`;
  }
}

/** 三份契约的诊断状态（`/v1/health`、doctor、测试一眼看全）。 */
export const CONTRACT_STATUSES = Object.freeze({
  mailbox: `ok(v${MAILBOX_API_VERSION ?? "none"})`,
  integrityCore: CORE_STATUS,
  auto: autoModuleStatus(),
});
