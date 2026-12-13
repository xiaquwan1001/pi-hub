/**
 * 会话「主人指针」的只读客户端 + 信箱投递 —— hub 侧的 attach 模式靠它判定「谁在写这份会话」。
 *
 * 指针协议（状态目录名 / key 算法 / 字段表 / TTL / `/proc` 判活）的真源是
 * `pi-session-integrity/core`（本文件**不复制**任何一条，见 REPORT §2.1）：
 *   `<agentDir>/session-integrity/owners/<sha256(realpath(session))[:32]>.owner.json`
 *
 * 本文件只留四件 hub 自己的事：
 *   1) 把 core 的「活/死」翻译成 hub 的诊断 reason（attach 日志、`peek` 告警要可读）；
 *   2) 把指针的 `mode`（`owner` / `viewer`）翻译成 hub 的动作（`ownerMode` / `livePlan`）——
 *      `owner` 活 ⇒ attach，`viewer` 活 ⇒ 有人只是打开着（只读路径不 spawn）；
 *   3) 按会话 id 定位 jsonl（`findSessionFileById`）；
 *   4) 往主人 pid 的信箱投递（`sendMailboxMessage`）—— 实现委托给 `pi-mailbox/contract`（同 D4 的做法）。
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
/**
 * 本文件认识的 core 契约版本；插件侧改了语义就 fail-open，而不是按旧字段判活。
 * 导出给 `test/plugin-core-api.mjs` 断言「装上的 core 就是这一版」（`CORE_API_VERSION === 3`，
 * 与插件侧 0.6.0 的 peek-mode 契约同版）。
 */
export const REQUIRED_CORE_API = 3;
/**
 * 指针 `mode` 的两个合法字面值（peek-mode-r1 契约，**只增字段**）：
 *   `owner`  —— 这个 pid 在写这份会话（0.5.x 指针没有这个字段，按它处理）；
 *   `viewer` —— 只是打开着（`session_start` 先写它，首次真写才原子升级成 `owner`）。
 */
const OWNER_MODES = new Set(["owner", "viewer"]);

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
 * 指针临界区锁是否被持有（`pi-session-integrity@0.6.0` 新增：`owners/<key>.lock/` 目录锁）。
 *
 * 为什么要看它：0.6.0 把「首次认领 / 接管 / 刷新指针」的 read→判定→write 放进这个 `mkdir`
 * 原子锁里。**锁被持有的那几毫秒里，读侧看到的是「暂时没有指针」**；hub 若据此 spawn，就会和
 * 正在认领的那个进程抢同一份 jsonl（双写）。所以「锁在」只说明「这一拍还没结论」，不能当「没有会话」。
 * 锁路径与 `ownerPath` 同目录、同 key，只是后缀换成 `.lock`（不自己重算 key，免得和 core 漂移）。
 * @param {string} file 会话 `.jsonl`
 * @returns {boolean}
 */
export function ownerLockHeld(file, { agentDir = AGENT_DIR } = {}) {
  if (!core) return false;
  const lock = ownerPath(file, agentDir).replace(/\.owner\.json$/, ".lock");
  try {
    return fs.statSync(lock).isDirectory() && !ownerLockStale(lock);
  } catch {
    return false;
  }
}

/** 与插件侧 `OWNER_LOCK_STALE_MS` 同值：临界区只有几次 fs 调用，5 s 只可能是残骸。 */
const OWNER_LOCK_STALE_MS = 5000;

function lockHolderOf(lock) {
  try {
    return JSON.parse(fs.readFileSync(path.join(lock, "holder.json"), "utf8"));
  } catch {
    return null;
  }
}

/**
 * 锁目录是不是**残骸**（`kill -9` 打进临界区留下的那把）——口径照 `pi-session-integrity` 的 `staleLock`：
 *   - 锁龄 > 5 s ⇒ 残骸（临界区远短于 5 s）；
 *   - `holder.json` 的 pid 已不在（pid + `/proc` starttime 都核不上）⇒ 残骸，立刻当无锁。
 *
 * 为什么必须判：hub 不 spawn ⇒ **没有进程会去回收那把锁**，不判残骸的话每次 `requireLive` 都等满 2 s
 * 再回 `409 session_locked`，会话被永久判死（`PLAN.md` §4.5 要避免的形态，也是插件自愈口径的差异）。
 * 只读判定，不改锁本身：抢锁/强夺仍然是插件的事。
 * @param {string} lock 锁目录（`owners/<key>.lock`）
 * @returns {boolean}
 */
export function ownerLockStale(lock) {
  let ageMs;
  try {
    ageMs = Date.now() - fs.statSync(lock).mtimeMs;
  } catch {
    return true; // 已经不在了（别人释放/强夺）：当无锁
  }
  if (ageMs > OWNER_LOCK_STALE_MS) return true;
  const holder = lockHolderOf(lock);
  if (holder && typeof holder.pid === "number" && core && typeof core.pidAlive === "function") {
    return !core.pidAlive(holder.pid, holder.startTime ?? null);
  }
  return false;
}

/**
 * 限时等指针锁释放（`livePlan` 之后、真正 spawn 之前调）。
 * 上限跟插件侧同一个量级（`OWNER_LOCK_TIMEOUT_MS = 2000`）：等不到就回可重试的 409，
 * **绝不**在锁还在的时候 spawn。
 * @returns {Promise<boolean>} true = 锁已释放（可以继续判定）
 */
export async function waitOwnerLockFree(file, { timeoutMs = 2000, stepMs = 25, agentDir = AGENT_DIR } = {}) {
  const started = Date.now();
  while (ownerLockHeld(file, { agentDir })) {
    if (Date.now() - started >= timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return true;
}

/**
 * 指针 `mode` 的**唯一**翻译口：小写字面值 `owner` / `viewer` 之外的一切（字段缺失、`null`、
 * `"VIEWER"`、`true`…）都按 `owner` 处理 —— 未知值绝不许把会话静默变成「只是打开着」。
 * @param {object|null} owner 指针记录（`readOwner().owner`）
 * @returns {"owner"|"viewer"}
 */
export function ownerMode(owner) {
  const raw = owner?.mode;
  return OWNER_MODES.has(raw) ? raw : "owner";
}

/** `mode` 是否是不认识的字面值（是则返回它的字符串形式，否则 null）：`readOwner` 把它标进 `reason`。 */
function unknownModeLiteral(owner) {
  const raw = owner?.mode;
  if (raw === undefined || raw === null || OWNER_MODES.has(raw)) return null;
  return String(raw);
}

/**
 * 把一份 `readOwner()` 结论翻译成 hub 的动作（`registry.open` 与 `ownerConflict` 共用这一个口）。
 * @param {{owner:object|null, alive:boolean, reason:string}|null} info
 * @param {{selfPid?:number, childPid?:number|null}} [opts]
 * @returns {{kind:"spawn"|"attach"|"viewer", owner:object|null, mode:string|"owner"|"viewer"|null, reason:string}}
 *   `spawn`  = 照旧起 pi（无指针 / 死指针 / 指针就是本进程 / 本会话的子进程；也是 viewer 的写路径接管）；
 *   `attach` = 活主人且 `mode=owner` ⇒ 只读跟随，不 spawn；
 *   `viewer` = 活主人且 `mode=viewer` ⇒ 有人只是打开着：只读路径不 spawn（`404 not_live`），
 *              写路径照旧 spawn 抢指针（= auto-upgrade）。
 */
export function livePlan(info, { selfPid = process.pid, childPid = null } = {}) {
  const owner = info?.alive && info.owner ? info.owner : null;
  const reason = info?.reason ?? "no-pointer";
  if (!owner) return { kind: "spawn", owner: null, mode: info?.mode ?? null, reason };
  const mode = ownerMode(owner);
  if (owner.pid === selfPid || (childPid && owner.pid === childPid)) return { kind: "spawn", owner, mode, reason };
  return { kind: mode === "viewer" ? "viewer" : "attach", owner, mode, reason };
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
 * 返回值里的 `mode`（peek-mode-r1）：`owner` / `viewer`，由 `ownerMode()` 这一个口翻译 ——
 * 指针没有 `mode` 字段（0.5.x）或写成了别的字面值时一律 `owner`，并把后者标进 `reason`
 * （`…+bad-mode(<原值>)`），既不猜协议也不静默降级成「只是打开着」。**只有 `alive:true` 时
 * `mode` 才有含义**；没有指针时它是 `owner`，别拿它当判据（判据永远是 `alive`）。
 *
 * @param {string} file 会话 `.jsonl`
 * @param {{selfPid?:number, agentDir?:string}} [opts]
 * @returns {{owner:object|null, alive:boolean, stalePointer:boolean, mode:"owner"|"viewer", reason:string}}
 *   `reason`：`no-pointer` / `bad-json` / `bad-pointer` / `self` / `pid-gone` /
 *   `starttime-mismatch` / `stale-heartbeat` / `alive`（core 判活）；`cli` / `cli-stale`（CLI 兜底）；
 *   `no-core(<原因>)`（两条退化路径都走不通 ⇒ fail-open 到 spawn）。
 *   `stalePointer` = 文件在但主人已死（可接管）。
 */
export function readOwner(file, opts = {}) {
  const agentDir = opts.agentDir ?? AGENT_DIR;
  const selfPid = opts.selfPid ?? process.pid;
  if (!core) {
    return verdict(
      readOwnerViaCli(file, agentDir) ?? {
        owner: null,
        alive: false,
        stalePointer: false,
        reason: `no-core(${CORE_STATUS})`,
      },
    );
  }
  const pointer = core.ownerPath(file, { agentDir });
  let raw;
  try {
    raw = fs.readFileSync(pointer, "utf8");
  } catch {
    return verdict({ owner: null, alive: false, stalePointer: false, reason: "no-pointer" });
  }
  let owner;
  try {
    owner = JSON.parse(raw);
  } catch {
    return verdict({ owner: null, alive: false, stalePointer: true, reason: "bad-json" });
  }
  if (!owner || typeof owner !== "object" || !Number.isInteger(owner.pid) || owner.pid <= 0) {
    return verdict({ owner: null, alive: false, stalePointer: true, reason: "bad-pointer" });
  }
  if (owner.pid === selfPid) {
    return verdict({ owner, alive: true, stalePointer: false, reason: "self" });
  }
  // 判活只有一处：`core.ownerAlive`（pid + starttime + 心跳 TTL 全在插件里）。这里只把
  // 「为什么死」翻译成 hub 的 reason —— 少了它，attach 日志与 peek 告警就只剩「不活」两个字。
  const startTime = core.procStartTime(owner.pid);
  if (startTime === null) {
    return verdict({ owner, alive: false, stalePointer: true, reason: "pid-gone" });
  }
  if (!owner.startTime || String(owner.startTime) !== startTime) {
    return verdict({ owner, alive: false, stalePointer: true, reason: "starttime-mismatch" });
  }
  if (!core.ownerAlive(owner, { agentDir, selfPid })) {
    return verdict({ owner, alive: false, stalePointer: true, reason: "stale-heartbeat" });
  }
  return verdict({ owner, alive: true, stalePointer: false, reason: "alive" });
}

/**
 * 给一份判定补上 `mode`（单点：所有 `readOwner` 出口都过这里，别在别处再算一遍 mode）。
 * @returns {{owner:object|null, alive:boolean, stalePointer:boolean, mode:"owner"|"viewer", reason:string}}
 */
function verdict({ owner, alive, stalePointer, reason }) {
  const bad = unknownModeLiteral(owner);
  return {
    owner,
    alive,
    stalePointer,
    mode: ownerMode(owner),
    reason: bad === null ? reason : `${reason}+bad-mode(${bad})`,
  };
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
