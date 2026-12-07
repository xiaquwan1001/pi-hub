/**
 * 会话「主人指针」的只读客户端 + 信箱投递 —— hub 侧的 attach 模式靠它判定「谁在写这份会话」。
 *
 * 指针协议的真源是 `pi-session-integrity`（A lane，已发布 0.5.0），落盘位置：
 *   `<agentDir>/session-integrity/owners/<sha256(realpath(session))[:32]>.owner.json`
 *   `{v, token, pid, startTime, sessionFile, cwd, mode, claimedAt, updatedAt}`
 *
 * **本模块只读指针，一个字节都不写**：写指针是 pi 子进程里的插件的事。hub 起的子进程会自己抢指针
 * 成为 owner，于是「hub 自己那个 pid」天然出现在指针里 —— 那个情形不算 attach（见 registry.open）。
 *
 * 判活口径与插件逐条一致（`core.mjs` 的 `ownerAlive`）：
 *   pid > 0 + `/proc/<pid>` 存在 + `/proc/<pid>/stat` 第 22 字段 === startTime +
 *   `Date.now() - Date.parse(updatedAt) <= 45_000`（主人每 15 s 刷一次，45 s = 3 个心跳）。
 *   任何一条说不上来都按「不活」处理 —— fail-open 到 spawn（= 接管），绝不静默进只读 attach。
 *   `pid === selfPid` 视为活（自证：那个 pid 就是本进程）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { AGENT_DIR, EXTRA_SESSION_DIRS, HOME, SESSIONS_DIR } from "./config.mjs";

/** 指针有效期（= 插件 `DEFAULT_TTL_MS`，3 个心跳周期）。 */
export const OWNER_TTL_MS = 45_000;
/** 指针所在的目录名（与插件 `STATE_DIRNAME` 同源）。 */
export const STATE_DIRNAME = "session-integrity";

/** 规范绝对路径（realpath 失败时退回 resolve）：指针的 key 按它算，两种写法必须是同一个 key。 */
export function canonicalSessionPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/** 会话文件 → 指针文件名的 key（sha256 前 32 位十六进制）。 */
export function sessionKey(file) {
  return crypto.createHash("sha256").update(canonicalSessionPath(file)).digest("hex").slice(0, 32);
}

export function ownersDir(agentDir = AGENT_DIR) {
  return path.join(agentDir, STATE_DIRNAME, "owners");
}

export function ownerPath(file, agentDir = AGENT_DIR) {
  return path.join(ownersDir(agentDir), `${sessionKey(file)}.owner.json`);
}

/** `/proc/<pid>/stat` 第 22 字段（starttime）；进程不在返回 null。用于排除 pid 复用。 */
function procStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let stat;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  // comm 里可能带空格/括号：按最后一个 ")" 之后再切字段。
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return rest[19] ?? null;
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
  const dir = ownersDir(agentDir);
  try {
    for (const name of fs.readdirSync(dir)) {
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
        if (fs.statSync(file).isFile()) return canonicalSessionPath(file);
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
 * pid 是否活着且就是指针记的那个进程。
 *
 * 非 Linux 没有 `/proc`：只剩 `kill(pid, 0)` 这一条（判不出 pid 复用，方向是 fail-open ——
 * 宁可判「说不清 → 不 attach」而多 spawn 一个 pi，也不会把死主当活主）。
 */
export function pidAlive(pid, startTime) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== "linux") {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === "EPERM";
    }
  }
  const actual = procStartTime(pid);
  if (actual === null) return false;
  if (!startTime) return false; // 指针没记 starttime ⇒ 无法排除 pid 复用 ⇒ 不认
  return String(startTime) === actual;
}

/**
 * 读一份会话的 owner 指针并判活。
 * @param {string} file 会话 `.jsonl`
 * @param {{now?:number, selfPid?:number, agentDir?:string}} [opts]
 * @returns {{owner:object|null, alive:boolean, stalePointer:boolean, reason:string}}
 *   `reason`：`no-pointer` / `bad-json` / `bad-pointer` / `self` / `pid-gone` /
 *   `starttime-mismatch` / `stale-heartbeat` / `alive`。`stalePointer` = 文件在但主人已死（可接管）。
 */
export function readOwner(file, opts = {}) {
  const now = opts.now ?? Date.now();
  const selfPid = opts.selfPid ?? process.pid;
  const pointer = ownerPath(file, opts.agentDir);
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
  const actual = procStartTime(owner.pid);
  if (actual === null) {
    return { owner, alive: false, stalePointer: true, reason: "pid-gone" };
  }
  if (!owner.startTime || String(owner.startTime) !== actual) {
    return { owner, alive: false, stalePointer: true, reason: "starttime-mismatch" };
  }
  // updatedAt 缺失/坏 ⇒ 不活（fail-open 到 spawn）：判不出心跳新旧时沉默进只读是更坏的结果。
  const age = now - Date.parse(owner.updatedAt ?? "");
  if (!Number.isFinite(age) || age > OWNER_TTL_MS) {
    return { owner, alive: false, stalePointer: true, reason: "stale-heartbeat" };
  }
  return { owner, alive: true, stalePointer: false, reason: "alive" };
}

/**
 * 信箱根（与 `pi-mailbox` 同一口径，四选一）：
 * `PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`。
 */
export function mailboxRoot(env = process.env, home = HOME) {
  for (const key of ["PI_MAILBOX_DIR", "PI_AUTO_MAILBOX_DIR", "PI_WECHAT_MAILBOX"]) {
    const value = typeof env[key] === "string" ? env[key].trim() : "";
    if (value) return value;
  }
  return path.join(home, ".pi", "agent", "mailbox");
}

/**
 * 往某个 pi 进程的信箱投一条消息：`<root>/inbox/<pid>/<ms>-<rand>.json`。
 *
 * 原子写（tmp + rename，0600）：读方按 `*.json` 扫目录，半截文件会被当成坏件扣掉 = 消息丢失。
 * 字段表与 `pi-mailbox/contract.writeMessage` 一致：`{text, from, ts, deliverAs?}`。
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
  const dir = path.join(message.root ?? mailboxRoot(), "inbox", String(pid));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${now}-${Math.random().toString(36).slice(2, 8)}.json`);
  /** @type {Record<string, unknown>} */
  const payload = { text: message.text, from: message.from ?? "pi-hub", ts: new Date(now).toISOString() };
  if (message.deliverAs) payload.deliverAs = message.deliverAs;
  const tmp = path.join(dir, `.${path.basename(file)}.tmp.${process.pid}`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw error;
  }
  return file;
}
