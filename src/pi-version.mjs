/**
 * pi 版本可见性 —— 实测 `pi --version`（doctor 打印 + `/v1/health` 可选字段）。
 *
 * 为什么单独一层：pi 升级是 hub 最大的契约漂移来源（事件名、CLI flag、会话 JSONL 头），
 * 所以「现在跑的 pi 是哪个版本」必须是一眼能看到的事实，而不是 README 里的一句「实测 1.8.0」。
 * 不做兼容矩阵，只做可见性：拿不到版本就老实报错，让 doctor 非 0 退出。
 *
 * 用 `timeout -k` 兜住挂死的 pi：doctor 不能因为一个坏二进制卡住；
 * 沙箱里没有 `timeout` 时退化为「直接 spawn + 自己的计时器」，口径仍然是「超时 = 失败」。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { killChildTree, piSpawnSpec } from "./pi-spawn.mjs";

/** Windows 上没有 timeout(1)，也起不了 .cmd 之外的东西 —— 直接由本进程的计时器兜底。 */
const TIMEOUT_BIN = process.platform === "win32" ? null : ["/usr/bin/timeout", "/bin/timeout"].find((p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}) ?? null;

const DEFAULT_TIMEOUT_MS = 15000;

/**
 * 跑一次 `pi --version`，解析出 x.y.z。
 * @param {string} piBin
 * @param {{timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, version?:string|null, raw?:string, error?:string}>}
 */
export function probePiVersion(piBin, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const seconds = Math.ceil(timeoutMs / 1000);
  const spec = piSpawnSpec(piBin, ["--version"]);
  const command = TIMEOUT_BIN ?? spec.file;
  const args = TIMEOUT_BIN ? ["-k", "2", String(seconds), piBin, "--version"] : spec.args;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...(TIMEOUT_BIN ? {} : spec.options) });
    } catch (err) {
      resolve({ ok: false, error: `spawn failed: ${err.message}` });
      return;
    }
    let out = "";
    let err = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 超时后整棵树收掉（Windows 上 pi 是 cmd.exe→pi.cmd→node，只杀直接子进程会留孤儿）。
      killChildTree(child, { force: true });
      resolve(value);
    };
    // 比 timeout(1) 多给 5s：正常情况下是 timeout 先动手并留下 124。
    const timer = setTimeout(
      () => finish({ ok: false, error: `pi --version 超时（${timeoutMs}ms 无结果）` }),
      timeoutMs + 5000,
    );
    timer.unref?.();
    child.stdout.on("data", (buf) => {
      out += buf;
    });
    child.stderr.on("data", (buf) => {
      err += buf;
    });
    child.on("error", (error) => finish({ ok: false, error: `spawn failed: ${error.message}` }));
    child.on("close", (code, signal) => {
      const text = `${out}\n${err}`.trim();
      if (code !== 0) {
        const head = text.split("\n")[0]?.slice(0, 200) ?? "";
        finish({ ok: false, error: `pi --version 退出 ${code ?? signal}${head ? `：${head}` : ""}` });
        return;
      }
      const match = /(\d+\.\d+\.\d+)/.exec(text);
      if (!match) {
        finish({ ok: false, error: `pi --version 输出里没有 x.y.z：${text.slice(0, 200)}` });
        return;
      }
      finish({ ok: true, version: match[1], raw: text });
    });
  });
}

/** 最近一次探测结果（`/v1/health` 读它，永远不阻塞请求）。 */
let snapshot = { version: null, checkedAt: null, error: null };

export function piVersionSnapshot() {
  return { ...snapshot };
}

/** 探测一次并更新快照；不抛错，失败只记 error。 */
export async function refreshPiVersion(piBin, opts) {
  const result = await probePiVersion(piBin, opts);
  snapshot = {
    version: result.ok ? result.version : null,
    checkedAt: new Date().toISOString(),
    error: result.ok ? null : result.error,
  };
  return result;
}

/**
 * 后台刷新（首次立即、之后每 intervalMs 一次）。定时器 unref：不拖住进程退出，
 * 探测失败也只是 health 里 piVersion 保持 null，不影响任何请求。
 */
export function startPiVersionRefresh(piBin, { intervalMs = 10 * 60 * 1000 } = {}) {
  const tick = () => {
    refreshPiVersion(piBin).catch(() => {});
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
