// 更新写入栅栏（HU-1）：把「切换期间新写必须拒绝、蓝绿旧色永久停写、未知不开放」做成
// 一份可注入、可跨进程读的文件状态 + 进程内计数。服务端所有会话写入口只调用这里的 assertWriteAllowed。
//
// 文件：`$CONFIG_DIR/update-fence.json`（0600，原子写）。
//   {version:1, updateId, mode:"reexec"|"bluegreen", ownerPid, targetVersion, blockedAll, activeColour, drain, at}
// 语义：
//   - 进程内 `activeWrites > 0` 或本进程持有 fence ⇒ 断言 busy；
//   - reexec：按实际绑定端口/归属核实旧实例 pid，只拦该 pid；新进程 pid 不同，正常接手写；
//   - bluegreen：blockedAll=true 时两色都停写；释放后只有实际 ACTIVE 色可写；
//     未知 ACTIVE（含缺失）、空/坏栅栏、未知本机颜色一律拒绝（不回落缓存色）；
//   - release 对蓝绿永远写回实际 activeColour 限制（不清文件、不无条件开放）；未知 ACTIVE 抛错保持停写。
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { colourPort, hotupdatePaths, readActiveColour } from "./hotupdate.mjs";

export const UPDATE_FENCE_FILE = "update-fence.json";

export function updateFencePath(configDir) {
  return path.join(configDir, UPDATE_FENCE_FILE);
}

export function readUpdateFence(configDir) {
  try {
    const data = JSON.parse(fs.readFileSync(updateFencePath(configDir), "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // 内容已写进去；chmod 失败不放大
  }
}

/** 本进程在蓝绿布局里的颜色（按 env 或当前绑定端口对 colourPort 推断；未知返回 null）。 */
export function resolveOwnColour({ configDir, env = process.env, port = null, boundAddress = null } = {}) {
  const explicit = String(env.PI_HUB_COLOUR ?? "").trim().toLowerCase();
  if (explicit === "blue" || explicit === "green") return explicit;
  const paths = hotupdatePaths({ configDir, env });
  const p = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : null;
  const bound = typeof boundAddress === "function" ? boundAddress() : boundAddress;
  const actual = p ?? (Number.isInteger(Number(bound?.port)) ? Number(bound.port) : null);
  if (!actual) return null;
  for (const colour of ["blue", "green"]) {
    if (colourPort(paths, colour) === actual) return colour;
  }
  return null;
}

function readJsonRecord(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function procStarttime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const fields = stat.slice(close + 2).split(" ");
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

/**
 * reexec 旧实例归属：只按**实际绑定端口**找对应 pidfile（hub-<port>.json，或 port 匹配的旧 hub.json），
 * 并核对 pid 存活/启动时间身份；不看目录里第一个 pidfile。无法证明时回落到当前进程 pid。
 */
export function resolveReexecOwnerPid({ configDir, boundAddress = null } = {}) {
  const bound = typeof boundAddress === "function" ? boundAddress() : boundAddress;
  const port = Number(bound?.port);
  if (!Number.isInteger(port) || port <= 0) return process.pid;
  const boundHost = typeof bound?.host === "string" ? bound.host.trim() : "";
  const candidates = [path.join(configDir, `hub-${port}.json`), path.join(configDir, "hub.json")];
  for (const file of candidates) {
    const data = readJsonRecord(file);
    if (!data) continue;
    const isLegacy = path.basename(file) === "hub.json";
    if (data.port !== undefined && Number(data.port) !== port) continue;
    if (isLegacy && Number(data.port) !== port) continue;
    const recHost = typeof data.host === "string" ? data.host.trim() : "";
    if (boundHost && recHost && recHost !== boundHost) {
      const wildcard = (h) => h === "0.0.0.0" || h === "::" || h === "";
      if (!wildcard(boundHost) && !wildcard(recHost)) continue;
    }
    const pid = Number(data.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (pid !== process.pid && !pidAlive(pid)) continue;
    if (Number.isInteger(data.pidStart)) {
      const start = procStarttime(pid);
      if (start !== null && Number(start) !== data.pidStart) continue;
    }
    return pid;
  }
  return process.pid;
}

/**
 * @param {object} opts
 *   configDir / env / boundAddress() / canSwitchBusy() → null | {reasonCode}
 */
export function createWriteFenceController({
  configDir,
  env = process.env,
  boundAddress = () => null,
  canSwitchBusy = async () => null,
  log = () => {},
  now = Date.now,
} = {}) {
  let inProcess = null; // {updateId, mode, released}
  let activeWrites = 0;
  let generation = 0;

  const ownColour = () => resolveOwnColour({ configDir, env, boundAddress });

  function evaluate() {
    if (inProcess && inProcess.released !== true) return { ok: false, reasonCode: "busy", source: "in_process" };
    let raw;
    try {
      raw = fs.readFileSync(updateFencePath(configDir), "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return { ok: true };
      return { ok: false, reasonCode: "busy", source: "fence_unreadable" };
    }
    // 空/坏栅栏不是「没有栅栏」：只有文件不存在才算无栅栏（正常路径）。
    if (!raw.trim()) return { ok: false, reasonCode: "busy", source: "fence_empty" };
    let fence;
    try {
      fence = JSON.parse(raw);
    } catch {
      return { ok: false, reasonCode: "busy", source: "fence_corrupt" };
    }
    if (!fence || typeof fence !== "object" || Array.isArray(fence)) return { ok: false, reasonCode: "busy", source: "fence_corrupt" };
    if (fence.mode === "reexec") {
      const owner = Number(fence.ownerPid);
      if (!Number.isInteger(owner) || owner <= 0) return { ok: false, reasonCode: "busy", source: "fence_corrupt" };
      if (owner === process.pid) return { ok: false, reasonCode: "busy", source: "reexec_old_pid" };
      return { ok: true };
    }
    if (fence.mode === "bluegreen") {
      if (fence.blockedAll === true) return { ok: false, reasonCode: "busy", source: "bluegreen_blocked" };
      if (fence.blockedAll !== false) return { ok: false, reasonCode: "busy", source: "fence_corrupt" };
      const paths = hotupdatePaths({ configDir, env });
      // 只认实际 ACTIVE 文件，不回落 fence.activeColour 缓存；缺失/非法一律拒绝。
      const actualActive = readActiveColour(paths.activeFile);
      if (!actualActive) return { ok: false, reasonCode: "busy", source: "bluegreen_active_unknown" };
      const mine = ownColour();
      if (!mine || mine !== actualActive) return { ok: false, reasonCode: "busy", source: "bluegreen_inactive_colour" };
      return { ok: true };
    }
    return { ok: false, reasonCode: "busy", source: "fence_unknown_mode" };
  }

  async function canSwitch() {
    if (activeWrites > 0) return { ok: false, reasonCode: "busy", generation };
    const busy = await canSwitchBusy();
    if (busy) return { ok: false, reasonCode: busy.reasonCode ?? "busy", generation };
    return { ok: true, generation };
  }

  async function acquireWriteFence({ updateId = null, mode = null, targetVersion = null } = {}) {
    if (mode !== "reexec" && mode !== "bluegreen") return { ok: false, reasonCode: "busy" };
    if (inProcess && !inProcess.released) return { ok: false, reasonCode: "busy" };
    const ownerPid = mode === "reexec" ? resolveReexecOwnerPid({ configDir, boundAddress }) : null;
    const doc = {
      version: 1,
      updateId: typeof updateId === "string" ? updateId.slice(0, 128) : null,
      mode,
      ownerPid,
      targetVersion: typeof targetVersion === "string" ? targetVersion.slice(0, 64) : null,
      blockedAll: true,
      activeColour: null,
      drain: null,
      at: new Date(now()).toISOString(),
    };
    try {
      writeJsonAtomic(updateFencePath(configDir), doc);
    } catch (err) {
      log("write fence acquire failed", String(err?.message ?? err).slice(0, 120));
      return { ok: false, reasonCode: "busy" };
    }
    inProcess = { updateId: doc.updateId, mode, released: false };
    let released = false;
    return {
      ok: true,
      release: async ({ drain = null } = {}) => {
        if (released) return;
        if (mode === "bluegreen") {
          const paths = hotupdatePaths({ configDir, env });
          const actual = readActiveColour(paths.activeFile);
          if (!actual) {
            // 未知当前色：不开放写入，保留 blockedAll；由 HU-2 记录非终态 unconfirmed。
            throw new Error("cannot release write fence: active colour unknown");
          }
          const next = {
            ...doc,
            blockedAll: false,
            activeColour: actual,
            drain: drain && typeof drain === "object" ? { drained: drain.drained === true, deferred: drain.deferred === true } : null,
            releasedAt: new Date(now()).toISOString(),
          };
          // 写失败不吞：保持 inProcess 未释放与 blockedAll，调用方按 unconfirmed 收尾。
          writeJsonAtomic(updateFencePath(configDir), next);
          released = true;
          inProcess = { ...inProcess, released: true };
          return;
        }
        // reexec：移除文件；旧进程的进程内状态保持到进程退出（self-reexec 走 fenceTransferred 不调用这里）。
        try {
          fs.unlinkSync(updateFencePath(configDir));
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        released = true;
        inProcess = null;
      },
    };
  }

  function assertWriteAllowed() {
    return evaluate();
  }

  function beginWrite() {
    activeWrites += 1;
    generation += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      activeWrites = Math.max(0, activeWrites - 1);
    };
  }

  return {
    canSwitch,
    acquireWriteFence,
    assertWriteAllowed,
    beginWrite,
    get activeWrites() {
      return activeWrites;
    },
    get generation() {
      return generation;
    },
    readFence: () => readUpdateFence(configDir),
  };
}
