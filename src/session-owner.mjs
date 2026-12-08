/**
 * 会话「主人指针」的只读客户端 + 信箱投递 —— hub 侧的 attach 模式靠它判定「谁在写这份会话」。
 *
 * 指针协议（状态目录名 / key 算法 / 字段表 / TTL / `/proc` 判活）的真源是
 * `pi-session-integrity/core`（本文件**不复制**任何一条，见 REPORT §2.1）：
 *   `<agentDir>/session-integrity/owners/<sha256(realpath(session))[:32]>.owner.json`
 *
 * 本文件只留三件 hub 自己的事：
 *   1) 把 core 的「活/死」翻译成 hub 的诊断 reason（attach 日志、`peek` 告警要可读）；
 *   2) 按会话 id 定位 jsonl（`findSessionFileById`）；
 *   3) 往主人 pid 的信箱投递（`sendMailboxMessage`）—— 实现委托给 `pi-mailbox/contract`（同 D4 的做法）。
 *
 * 信箱（根解析 / 投递件字段表 / 原子写）的真源是 `pi-mailbox/contract`（`package.json` 的 dependencies
 * 声明同一个包），本文件**不复制**任何一条：以前这里自己拼 `inbox/<pid>/<ms>-<rand>.json`，于是漏了
 * `~` 展开（`PI_MAILBOX_DIR=~/mbox` 两侧落点不同 ⇒ 静默丢信）与 `expiresAt`（pid 复用后旧指令像新消息）。
 *
 * **一个字节都不写指针**：写指针是 pi 子进程里的插件的事。hub 起的子进程会自己抢指针成为 owner，
 * 于是「hub 自己那个 pid」天然出现在指针里 —— 那个情形不算 attach（见 `registry.open`）。
 *
 * 两条退化路径，方向都是 fail-open 到 spawn（= 接管），绝不静默进只读 attach：
 *   - core 解析不到 ⇒ 先用 CLI `pi-session-integrity owner <session> --json` 兜底（同一份判定）；
 *     CLI 也不在 PATH ⇒ 判「无指针」。
 *   - core 在但 `CORE_API_VERSION !== 3` ⇒ 不按旧假设猜协议，判「无指针」。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { mailboxRoot, writeMessage } from "pi-mailbox/contract";
import { AGENT_DIR, EXTRA_SESSION_DIRS, SESSIONS_DIR } from "./config.mjs";

/** 信箱根的唯一解析口径在 `pi-mailbox/contract`（`PI_MAILBOX_DIR` 优先，`~` 前缀展开）。 */
export { mailboxRoot };

/** 协议真源（`pi-hub/package.json` 的 dependencies 里声明同一个包）。 */
const CORE_SPEC = "pi-session-integrity/core";
/** 本文件认识的 core 契约版本；插件侧改了语义就 fail-open，而不是按旧字段判活。 */
const REQUIRED_CORE_API = 3;

const requireCore = createRequire(import.meta.url);

/**
 * 解析 `pi-session-integrity/core`：`require()` 直接同步拿 ESM（core 无顶层 await）。
 * @returns {{mod: object|null, problem: string}}
 */
function resolveCore() {
  try {
    return { mod: requireCore(CORE_SPEC), problem: "" };
  } catch (error) {
    return { mod: null, problem: `${error.code ?? "resolve-failed"}: ${error.message}` };
  }
}

const resolved = resolveCore();
const core = resolved.mod && resolved.mod.CORE_API_VERSION === REQUIRED_CORE_API ? resolved.mod : null;

/**
 * core 的可用性（`ok` / `api-mismatch(N)` / 解析错误码）：`doctor` 与测试用它一眼分清
 * 「协议没变」和「根本没装上」。
 */
export const CORE_STATUS = core
  ? "ok"
  : resolved.mod
    ? `api-mismatch(${resolved.mod.CORE_API_VERSION ?? "none"}, want ${REQUIRED_CORE_API})`
    : resolved.problem;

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

// 导出面**就是插件的函数本身**（不是「算得一样」的副本）：谁在 hub 里内联一份等价实现，
// `test/owner-attach.mjs` 的 identity 断言立刻红。
/** 规范绝对路径：指针 key、锁协议、定位三处都按它算，两种写法必须同一个 key。 */
export const canonicalSessionPath = core ? core.canonicalSessionPath : unavailable("canonicalSessionPath");
/** 会话文件 → 指针文件名的 key。 */
export const sessionKey = core ? core.sessionKey : unavailable("sessionKey");

/** 这两个要带 hub 的 `AGENT_DIR` 默认值，所以是薄包装（协议本身仍在 core）。 */
export function ownersDir(agentDir = AGENT_DIR) {
  if (!core) return unavailable("ownersDir")();
  return core.ownersDir({ agentDir });
}

export function ownerPath(file, agentDir = AGENT_DIR) {
  if (!core) return unavailable("ownerPath")();
  return core.ownerPath(file, { agentDir });
}

/**
 * 兜底：本机 PATH 上有 `pi-session-integrity`、但模块解析不到时，用它的 CLI 拿同一份判定。
 * 退出码 3 = 「有死指针」也是正常返回（JSON 照旧可用），所以只看 stdout。
 * @returns {{owner:object|null, alive:boolean, stalePointer:boolean, reason:string}|null} 不可用返回 null
 */
function readOwnerViaCli(file, agentDir) {
  const run = spawnSync("pi-session-integrity", ["owner", file, "--json"], {
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  });
  if (run.error || typeof run.stdout !== "string" || !run.stdout.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return null;
  }
  if (parsed?.owner?.pid) {
    return { owner: parsed.owner, alive: true, stalePointer: false, reason: "cli" };
  }
  if (parsed?.stalePointer?.pid) {
    return { owner: null, alive: false, stalePointer: true, reason: "cli-stale" };
  }
  return { owner: null, alive: false, stalePointer: false, reason: "no-pointer" };
}

/**
 * 读一份会话的 owner 指针并判活。
 * @param {string} file 会话 `.jsonl`
 * @param {{selfPid?:number, agentDir?:string}} [opts]
 * @returns {{owner:object|null, alive:boolean, stalePointer:boolean, reason:string}}
 *   `reason`：`no-pointer` / `bad-json` / `bad-pointer` / `self` / `pid-gone` /
 *   `starttime-mismatch` / `stale-heartbeat` / `alive`（core 判活）；`cli` / `cli-stale`（CLI 兜底）；
 *   `no-core(<原因>)`（两条退化路径都走不通 ⇒ fail-open 到 spawn）。
 *   `stalePointer` = 文件在但主人已死（可接管）。
 */
export function readOwner(file, opts = {}) {
  const agentDir = opts.agentDir ?? AGENT_DIR;
  const selfPid = opts.selfPid ?? process.pid;
  if (!core) {
    return (
      readOwnerViaCli(file, agentDir) ?? {
        owner: null,
        alive: false,
        stalePointer: false,
        reason: `no-core(${CORE_STATUS})`,
      }
    );
  }
  const pointer = core.ownerPath(file, { agentDir });
  let raw;
  try {
    raw = fs.readFileSync(pointer, "utf8");
  } catch {
    return { owner: null, alive: false, stalePointer: false, reason: "no-pointer" };
  }
  let owner;
  try {
    owner = JSON.parse(raw);
  } catch {
    return { owner: null, alive: false, stalePointer: true, reason: "bad-json" };
  }
  if (!owner || typeof owner !== "object" || !Number.isInteger(owner.pid) || owner.pid <= 0) {
    return { owner: null, alive: false, stalePointer: true, reason: "bad-pointer" };
  }
  if (owner.pid === selfPid) {
    return { owner, alive: true, stalePointer: false, reason: "self" };
  }
  // 判活只有一处：`core.ownerAlive`（pid + starttime + 心跳 TTL 全在插件里）。这里只把
  // 「为什么死」翻译成 hub 的 reason —— 少了它，attach 日志与 peek 告警就只剩「不活」两个字。
  const startTime = core.procStartTime(owner.pid);
  if (startTime === null) {
    return { owner, alive: false, stalePointer: true, reason: "pid-gone" };
  }
  if (!owner.startTime || String(owner.startTime) !== startTime) {
    return { owner, alive: false, stalePointer: true, reason: "starttime-mismatch" };
  }
  if (!core.ownerAlive(owner, { agentDir, selfPid })) {
    return { owner, alive: false, stalePointer: true, reason: "stale-heartbeat" };
  }
  return { owner, alive: true, stalePointer: false, reason: "alive" };
}

/**
 * `entry=null` 时的兜底：按会话 id 找 jsonl 文件。
 *
 * 为什么需要：桌面刚开一个会话、一句话没说时 pi **还不建 jsonl**，`findSession(id)` 只扫文件头
 * ⇒ 拿不到 sessionFile ⇒ 看不到主人指针 ⇒ hub 仍然 spawn，双写回归。指针里就写着 `sessionFile`，
 * 所以先扫 `owners/`（O(活主人数)，便宜且不依赖 sessions 目录配置）；找不到再按已知会话目录递归
 * 找文件名含 id 的 `*.jsonl`（pi 的命名是 `<timestamp>_<id>.jsonl`）。
 *
 * 只做**定位**，判活仍由 `readOwner()` 决定；找不到/读不了就返回 null（调用方照原逻辑 404 或 spawn）。
 * @param {string} id
 * @param {{agentDir?:string, sessionDirs?:string[]}} [opts]
 * @returns {string|null}
 */
export function findSessionFileById(id, opts = {}) {
  const wanted = typeof id === "string" ? id.trim() : "";
  if (!wanted || wanted.length < 8 || !/^[\w.-]+$/.test(wanted)) return null;
  const agentDir = opts.agentDir ?? AGENT_DIR;
  // core 不可用时 owners/ 的路径都不知道 ⇒ 跳过这一段，直接按会话目录找。
  try {
    const dir = core ? core.ownersDir({ agentDir }) : "";
    for (const name of dir ? fs.readdirSync(dir) : []) {
      if (!name.endsWith(".owner.json")) continue;
      let rec;
      try {
        rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      } catch {
        continue;
      }
      const file = typeof rec?.sessionFile === "string" ? rec.sessionFile : "";
      if (!file || !path.basename(file).includes(wanted)) continue;
      try {
        if (fs.statSync(file).isFile()) return core.canonicalSessionPath(file);
      } catch {
        // 指针里的路径已经不在了：继续找
      }
    }
  } catch {
    // owners 目录不存在：正常（没装插件/还没人认领）
  }
  const roots = opts.sessionDirs ?? [SESSIONS_DIR, ...EXTRA_SESSION_DIRS];
  const walk = (cur, depth) => {
    if (depth > 2) return null;
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isFile() && ent.name.endsWith(".jsonl") && ent.name.includes(wanted)) return canonicalSessionPath(full);
      if (ent.isDirectory()) {
        const hit = walk(full, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (const root of roots) {
    if (!root) continue;
    const hit = walk(root, 0);
    if (hit) return hit;
  }
  return null;
}

/**
 * 投递件的有效期：10 分钟。
 *
 * 为什么写死这个值：读方（`pi-mailbox/index.ts` 的 drain）每 4s 扫一次 `inbox/<pid>/`，10 分钟 ≈ 150 次
 * 扫盘都没投出去，只可能是「主人 pid 已死、新会话复用了这个 pid」——那时这条指令是给上一个会话的，
 * 必须被扣下（`delivery.ts` 的 `isExpired()`）而不是当新消息执行。手机端在 hub 上发的 prompt 是「现在就说」，
 * 不排队过夜，所以这个窗口给得足够宽（远大于 150 次轮询），不做成配置项。
 */
const HUB_MAILBOX_TTL_MS = 10 * 60_000;

/**
 * 往某个 pi 进程的信箱投一条消息：`<root>/inbox/<pid>/<ms>-<rand>.json`。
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
