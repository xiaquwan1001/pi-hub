/**
 * 插件契约唯一加载/归一出口（hub↔插件接缝：契约包解析与状态诊断）。
 *
 * 这里只做「加载 + 版本门 + 状态」薄适配，不放业务规则（owner 判活/mode 翻译、auto 归一与
 * 回收判据仍在核心 `session-owner.mjs` / `auto-status.mjs`）。
 *
 * 归属退回（maintenance-slim-r2 T4）：
 *   - 三份插件契约包（`pi-mailbox` / `pi-session-integrity` / `pi-auto-unattended`）不再是 hub
 *     的运行时依赖（`package.json` 降 `devDependencies`，仅开发/测试/契约对拍安装）；
 *   - 因此加载全部走 `createRequire` + try/catch（**无静态 import**），缺包不拖垮启动，
 *     统一 fail-open 并保留诊断状态；装得上时导出面仍是插件函数本体（identity 断言不弱化）；
 *   - 信箱（根解析 / 投递件字段表 / 原子写）的语义归插件侧 `pi-mailbox/contract`，hub 只留
 *     `sendMailboxMessage` 这一处薄调用（TTL 口径是 hub 的唯一附加语义）。
 *
 * 契约包：
 *   - `pi-mailbox/contract`：根解析 `mailboxRoot` / 投递 `writeMessage`；缺包时调用抛明确错误；
 *   - `pi-session-integrity/core`：`CORE_API_VERSION` 必须等于 `REQUIRED_CORE_API`，否则 fail-open
 *     （core 不可用，核心退回 CLI/no-pointer 口径）；
 *   - `pi-auto-unattended/contract`：版本接受表与归一在 `auto-status.mjs`（它调用本模块的
 *     `loadAutoContract`），坏 contract 一律 fail-open。
 */
import { createRequire } from "node:module";

const boundaryRequire = createRequire(import.meta.url);

/** 核心 `pi-session-integrity/core` 契约规格与版本。 */
const CORE_SPEC = "pi-session-integrity/core";
export const REQUIRED_CORE_API = 3;

/** `pi-auto-unattended/contract` 子路径规格（纯 Node 可 require 的 .mjs）。 */
export const AUTO_CONTRACT_SPEC = "pi-auto-unattended/contract";

/** `pi-auto-boot/contract` 子路径规格（纯 Node 可 require 的 .mjs；T9 起 boot 读写/校验语义真源）。 */
export const BOOT_CONTRACT_SPEC = "pi-auto-boot/contract";

/** 信箱契约子路径规格（纯 Node 可 require 的 .mjs）。 */
export const MAILBOX_CONTRACT_SPEC = "pi-mailbox/contract";

/** 解析插件契约（供 `auto-status.mjs` 与诊断统一走这条 require）。 */
export function loadAutoContract(spec = AUTO_CONTRACT_SPEC) {
  return boundaryRequire(spec);
}

/** 解析 `pi-auto-boot/contract`（boot 配置读写/校验唯一入口；缺失时抛明确错误，调用方映射既有 boot_* 错误码）。 */
export function requireBootContract(spec = BOOT_CONTRACT_SPEC) {
  return boundaryRequire(spec);
}

function tryRequire(spec) {
  try {
    return { mod: boundaryRequire(spec), problem: "" };
  } catch (error) {
    return { mod: null, problem: `${error.code ?? "resolve-failed"}: ${error.message}` };
  }
}

// ---------- 信箱契约（可选；缺包 fail-open，调用时才明确报错） ----------
const resolvedMailbox = tryRequire(MAILBOX_CONTRACT_SPEC);
const mailbox = resolvedMailbox.mod;

/** 信箱契约状态（`/v1/health`、doctor、测试一眼看全）。 */
export const MAILBOX_STATUS = mailbox
  ? `ok(v${mailbox.MAILBOX_API_VERSION ?? mailbox.CONTRACT_VERSION ?? "none"})`
  : resolvedMailbox.problem;

function unavailableMailbox(name) {
  return () => {
    throw new Error(`pi-mailbox/contract 不可用（${MAILBOX_STATUS}）：算不出 ${name}`);
  };
}

/** 信箱契约原样透出（identity：`mailboxRoot === contract.mailboxRoot`；缺包时为明确报错的替身）。 */
export const mailboxRoot = typeof mailbox?.mailboxRoot === "function" ? mailbox.mailboxRoot : unavailableMailbox("mailboxRoot");
export const writeMessage = typeof mailbox?.writeMessage === "function" ? mailbox.writeMessage : unavailableMailbox("writeMessage");
export const MAILBOX_API_VERSION = mailbox?.MAILBOX_API_VERSION ?? null;

/**
 * 投递件的有效期：10 分钟。
 *
 * 为什么写死这个值：读方（`pi-mailbox/index.ts` 的 drain）每 4s 扫一次 `inbox/<pid>/`，10 分钟 ≈ 150 次
 * 扫盘都没投出去，只可能是「主人 pid 已死、新会话复用了这个 pid」——那时这条指令是给上一个会话的，
 * 必须被扣下（`delivery.ts` 的 `isExpired()`）而不是当新消息执行。手机端在 hub 上发的 prompt 是「现在就说」，
 * 不排队过夜，所以这个窗口给得足够宽（远大于 150 次轮询），不做成配置项。
 */
export const HUB_MAILBOX_TTL_MS = 10 * 60_000;

/**
 * 往某个 pi 进程的信箱投一条消息：`<root>/inbox/<pid>/<ms>-<rand>.json`（hub 侧唯一信箱调用点）。
 *
 * 实现是 `pi-mailbox/contract.writeMessage()`（原子写 + 字段表都由它定，本函数只补 hub 的两个口径）：
 * `from` 默认 `"pi-hub"`、`expiresAt` 固定写（见 `HUB_MAILBOX_TTL_MS`）。
 *
 * @param {{pid:number, text:string, from?:string, deliverAs?:"steer"|"followUp", root?:string, now?:number}} message
 * @returns {string} 落盘路径
 */
export function sendMailboxMessage(message) {
  const pid = message?.pid;
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`sendMailboxMessage: bad pid ${pid}`);
  if (typeof message.text !== "string" || !message.text.trim()) {
    throw new Error("sendMailboxMessage: text is required");
  }
  const now = message.now ?? Date.now();
  return writeMessage({
    pid,
    text: message.text,
    from: message.from ?? "pi-hub",
    deliverAs: message.deliverAs,
    expiresAt: new Date(now + HUB_MAILBOX_TTL_MS).toISOString(),
    root: message.root ?? mailboxRoot(),
    now,
  });
}

// ---------- integrity core 契约 ----------
const resolvedCore = tryRequire(CORE_SPEC);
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

function bootModuleStatus() {
  try {
    const mod = boundaryRequire(BOOT_CONTRACT_SPEC);
    return typeof mod?.readBootList === "function" ? "ok" : "invalid-contract";
  } catch (error) {
    return `${error.code ?? "resolve-failed"}: ${error.message}`;
  }
}

/** 四份契约的诊断状态（`/v1/health`、doctor、测试一眼看全）。 */
export const CONTRACT_STATUSES = Object.freeze({
  mailbox: MAILBOX_STATUS,
  integrityCore: CORE_STATUS,
  auto: autoModuleStatus(),
  boot: bootModuleStatus(),
});
