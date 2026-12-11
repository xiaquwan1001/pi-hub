// desktop-gate.mjs —— 「人已经在图形桌面 ⇒ 这次开机不拉自动化会话」闸门。
//
// 用户口径（2026-12-09）：「开机 5 min 内用户进入图形桌面就不要拉自动化 agent，免得撞车」。
// 撞车的两种形态：同一个 cwd 的会话锁（人开 TUI、hub 同时也 spawn 一个）与 CPU/额度。
//
// 判据只有一个廉价事实：**此刻这个用户的图形会话是否活跃**
//   `systemctl --user is-active graphical-session.target` → `active` / 其它
// 为什么这个判据够：闸门只挂在**开机那一批**（`pi-hub-boot.service`，`OnBootSec=90s`，无 `Persistent`），
// 所以「此刻活跃」⇔「开机后（grace 窗口内）进过桌面」。预约条目走另一条 `pi-hub-boot-schedule.service`
// （`OnCalendar=*:0/5`，**不带 --desktop-grace**）：定时拉起的语义就是「到点就跑」，
// 不能因为人坐在电脑前就永远不跑。要更严就得引 loginctl 时间戳解析，换不来判据强度。
//
// 时间轴：服务在 boot+90s 启动。
//   - 90s 时已活跃 → 立刻整批跳过（等都不等）；
//   - 不活跃 → 每 5s 探一次到 **boot+grace**；期间桌面出现 → 立刻跳过；
//   - 到 boot+grace 仍无桌面（headless/ssh 开机）→ 放行。
// 即「宁可晚 3.5 min，也不与人撞车」；grace 窗口内的等待是这条口径的代价，不是 bug。
//
// 真跑与判定分开：`awaitDesktopGate()` 收 `probe`/`now`/`sleep` 注入点，单测用假时钟不睡觉。
import fs from "node:fs";
import { execFile } from "node:child_process";

/** 轮询间隔：5s 足够灵敏（人登录到桌面握手不会更快），一分钟也就 12 次 systemctl。 */
export const DEFAULT_POLL_MS = 5000;
/**
 * 判「图形会话活跃」的 user unit。GNOME（本机）/KDE 登录后都会启它。
 * 失败方向是**放行**（恒 false = 闸门退化成关，照旧拉会话），不会误跳过 —— 换成
 * 自定义 WM 不启这个 target 时，需要改判据（见 2026-11-19 pi-auto 的 loginctl 版本做法：
 * loginctl 按 Class=user + Type=wayland/x11/mir 判，别把 greeter 算进来）。
 */
export const DESKTOP_UNIT = "graphical-session.target";

/**
 * 开机时刻（ms）。`/proc/stat` 的 `btime` 是整秒 ⇒ 误差 < 1 s，分钟级闸门不敏感；
 * 读不到（非 Linux / 容器）就退回 `nowMs` = 「从此刻起算 grace」，并让调用方据此打日志。
 * @returns {{ok:boolean, bootMs:number}}
 */
export function bootTimeMs({ readFile = (p) => fs.readFileSync(p, "utf8"), nowMs = Date.now() } = {}) {
  try {
    const raw = readFile("/proc/stat");
    const seconds = Number(/^btime (\d+)$/m.exec(String(raw))?.[1]);
    if (!Number.isFinite(seconds) || seconds <= 0) return { ok: false, bootMs: nowMs };
    return { ok: true, bootMs: seconds * 1000 };
  } catch {
    return { ok: false, bootMs: nowMs };
  }
}

/** 真实判据：`systemctl --user is-active graphical-session.target` 的 stdout 是否 `active`。 */
export function isDesktopActive({ unit = DESKTOP_UNIT, execFileImpl = execFile, timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    execFileImpl("systemctl", ["--user", "is-active", unit], { timeout: timeoutMs }, (err, stdout) => {
      // is-active 对 inactive 返回退出码 3，所以只看 stdout；但「命令不存在」也要算不活跃。
      const state = String(stdout ?? "").trim();
      if (state === "active") return resolve(true);
      if (err && err.code === "ENOENT") return resolve(false);
      resolve(false);
    });
  });
}

/**
 * 等到「桌面出现」或「boot+grace 到期」为止。
 *
 * @param {object} opts
 *   graceMs  窗口（<=0 = 关闸门，立即放行，不探一次）
 *   bootMs   开机时刻（`bootTimeMs()` 的 bootMs）
 *   probe    `async () => boolean`：桌面是否活跃
 *   now/sleep/pollMs/log  注入点（单测用假时钟）
 * @returns {{skipped:boolean, waitedMs:number, polls:number}}
 */
export async function awaitDesktopGate({
  graceMs,
  bootMs,
  probe,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollMs = DEFAULT_POLL_MS,
  log = () => {},
} = {}) {
  if (!(graceMs > 0)) return { skipped: false, waitedMs: 0, polls: 0 };
  const deadline = bootMs + graceMs;
  const start = now();
  const graceText = `${Math.round(graceMs / 1000)}s`;
  // 只在开始时打一行：中间 3.5 min 每 5s 一行 journal 是噪音。
  log(`BOOT wait desktop_gate grace=${graceText} until=boot+${graceText}`);
  let polls = 0;
  for (;;) {
    polls += 1;
    if (await probe()) {
      const waitedMs = Math.max(0, now() - start);
      log(`BOOT desktop_gate=hit waited=${Math.round(waitedMs / 1000)}s grace=${graceText}`);
      return { skipped: true, waitedMs, polls };
    }
    const remain = deadline - now();
    if (remain <= 0) {
      log(`BOOT desktop_gate=pass waited=${Math.round(Math.max(0, now() - start) / 1000)}s grace=${graceText}`);
      return { skipped: false, waitedMs: Math.max(0, now() - start), polls };
    }
    await sleep(Math.min(pollMs, remain));
  }
}
