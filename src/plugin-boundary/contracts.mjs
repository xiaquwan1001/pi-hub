/**
 * 插件契约唯一加载/归一出口（hub↔插件接缝：契约包解析与状态诊断）。
 *
 * 这里只做「加载 + 版本门 + 状态」薄适配，不放业务规则（owner 判活/mode 翻译、会话判活与
 * 回收判据仍在核心 `session-owner.mjs` / `auto-status.mjs`）。
 *
 * 归属退回（maintenance-slim-r2 T4 / 去插件化）：
 *   - 插件契约包（`pi-mailbox` / `pi-session-integrity`）不再是 hub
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
 *   - `pi-auto-unattended/contract` 已退役，不再加载或声明依赖；通用宿主后台租约走 `session-liveness.mjs`；
 *   - `pi-auto-boot/contract` 薄调用（boot 路由）已随去插件化退场，不再加载该契约。
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { resolveAgentDir } from "../config-dir.mjs";

const boundaryRequire = createRequire(import.meta.url);

/** 核心 `pi-session-integrity/core` 契约规格与版本。 */
const CORE_SPEC = "pi-session-integrity/core";
export const REQUIRED_CORE_API = 3;

/** 信箱契约子路径规格（纯 Node 可 require 的 .mjs）。 */
export const MAILBOX_CONTRACT_SPEC = "pi-mailbox/contract";

// 全局安装的 Hub 不带 devDependencies。只在自身解析不到入口时查 Pi 个人 npm 树；
// 加载已解析的入口时若插件缺传递依赖，不能再换另一份实现掩盖故障。
function contractEntry(spec) {
  try {
    return boundaryRequire.resolve(spec);
  } catch (error) {
    const agent = resolveAgentDir();
    if (error.code !== "MODULE_NOT_FOUND" || error.path || !path.isAbsolute(agent)) throw error;
    const npm = path.join(agent, "npm");
    const root = path.join(npm, "node_modules", spec.split("/")[0]);
    if (!fs.existsSync(path.join(root, "package.json"))) throw error;
    // 保留 exports 子路径语义。createRequire 会向上查找，加载前验证实际命中的是指定包。
    const entry = createRequire(path.join(npm, "package.json")).resolve(spec);
    if (!fs.realpathSync(entry).startsWith(fs.realpathSync(root) + path.sep)) throw error;
    return entry;
  }
}

function tryRequire(spec) {
  let entry;
  try {
    entry = contractEntry(spec);
    return { mod: boundaryRequire(entry), problem: "" };
  } catch (error) {
    return { mod: null, problem: `${error?.code ?? "unknown"} (${entry ? "load" : "resolve"})` };
  }
}

// ---------- 信箱契约（可选；缺包 fail-open，调用时才明确报错） ----------
const resolvedMailbox = tryRequire(MAILBOX_CONTRACT_SPEC);
const mailbox = typeof resolvedMailbox.mod?.mailboxRoot === "function" && typeof resolvedMailbox.mod?.writeMessage === "function"
  ? resolvedMailbox.mod : null;

export function hasMailboxContract() {
  return mailbox !== null;
}

/** 信箱契约状态（doctor 与测试）。 */
export const MAILBOX_STATUS = mailbox
  ? `ok(v${mailbox.MAILBOX_API_VERSION ?? mailbox.CONTRACT_VERSION ?? "none"})`
  : resolvedMailbox.problem || "invalid-exports";

function unavailableMailbox() {
  // 错误消息会原样返回客户端，不带本机路径或 Node 的 require stack。
  throw new Error("无法转发到桌面会话：信箱插件不可用，请在主机运行 pi-hub status --doctor。");
}

/** 信箱契约原样透出（identity；缺包时为明确报错的替身）。 */
export const mailboxRoot = mailbox ? mailbox.mailboxRoot : unavailableMailbox;
export const writeMessage = mailbox ? mailbox.writeMessage : unavailableMailbox;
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

/** 契约诊断状态（doctor、测试；auto 判活与 boot 契约已退场）。 */
export const CONTRACT_STATUSES = Object.freeze({
  mailbox: MAILBOX_STATUS,
  integrityCore: CORE_STATUS,
});
