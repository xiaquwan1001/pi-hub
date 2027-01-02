// 更新写入栅栏（HU-1）：把「切换期间新写必须拒绝、蓝绿旧色永久停写、未知不开放」做成
// 一份可注入、可跨进程读的文件状态 + 进程内计数。服务端所有会话写入口只调用这里的 assertWriteAllowed。
//
// 文件：`$CONFIG_DIR/update-fence.json`（0600，原子写）。
//   {version:1, updateId, mode:"reexec"|"bluegreen", ownerPid, targetVersion, blockedAll, activeColour, drain, at}
// 语义：
//   - 进程内 `activeWrites > 0` 或本进程持有 fence ⇒ 断言 busy；
//   - reexec：只拦 ownerPid（旧单实例进程）；新进程 pid 不同，正常接手写；
//   - bluegreen：blockedAll=true 时两色都停写；释放后只有实际 ACTIVE 色可写，未知 ACTIVE/未知本机颜色一律拒绝；
//   - release 对蓝绿永远写回 activeColour 限制（不清文件、不无条件开放）；未知 ACTIVE 抛错保持停写。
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

function pidFromPidfile(configDir) {
  try {
    for (const name of fs.readdirSync(configDir)) {
      if (!/^hub-\d+\.json$/.test(name) && name !== "hub.json") continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(configDir, name), "utf8"));
        const pid = Number(data?.pid);
        if (Number.isInteger(pid) && pid > 0) return pid;
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return null;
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
    let fence;
    try {
      const raw = fs.readFileSync(updateFencePath(configDir), "utf8");
      if (!raw) return { ok: true };
      fence = JSON.parse(raw);
      if (!fence || typeof fence !== "object" || Array.isArray(fence)) return { ok: false, reasonCode: "busy", source: "fence_corrupt" };
    } catch (err) {
      if (err?.code === "ENOENT") return { ok: true };
      return { ok: false, reasonCode: "busy", source: "fence_unreadable" };
    }
    if (fence.mode === "reexec") {
      if (Number(fence.ownerPid) === process.pid) return { ok: false, reasonCode: "busy", source: "reexec_old_pid" };
      return { ok: true };
    }
    if (fence.mode === "bluegreen") {
      if (fence.blockedAll === true) return { ok: false, reasonCode: "busy", source: "bluegreen_blocked" };
      const paths = hotupdatePaths({ configDir, env });
      const actualActive = readActiveColour(paths.activeFile);
      const active = actualActive ?? (fence.activeColour === "blue" || fence.activeColour === "green" ? fence.activeColour : null);
      const mine = ownColour();
      if (!active || !mine || mine !== active) return { ok: false, reasonCode: "busy", source: "bluegreen_inactive_colour" };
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
    const ownerPid = mode === "reexec" ? (pidFromPidfile(configDir) ?? process.pid) : null;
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
      release: async ({ activeColour = null, drain = null } = {}) => {
        if (released) return;
        if (mode === "bluegreen") {
          const paths = hotupdatePaths({ configDir, env });
          const actual = readActiveColour(paths.activeFile);
          const chosen =
            actual ??
            (activeColour === "blue" || activeColour === "green" ? activeColour : null);
          if (!chosen) {
            // 未知当前色：不开放写入，保留 blockedAll；由 HU-2 记录非终态 unconfirmed。
            throw new Error("cannot release write fence: active colour unknown");
          }
          const next = {
            ...doc,
            blockedAll: false,
            activeColour: chosen,
            drain: drain && typeof drain === "object" ? { drained: drain.drained === true, deferred: drain.deferred === true } : null,
            releasedAt: new Date(now()).toISOString(),
          };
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
