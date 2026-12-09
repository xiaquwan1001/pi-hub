#!/usr/bin/env node
/**
 * 真 systemd 冒烟测试壳（.pi/plans/cli-r2/PLAN.md 契约 B）。
 *
 * 默认什么都不跑：真 systemd 语义只有在本机用户会话里才可信，CI/单测环境（GitHub runner
 * 没有可用的 user session bus）必须诚实地 SKIP，而不是把「装不上单元」记成 FAIL 或偷偷跑真的
 * systemctl。要跑就显式给开关：
 *
 *   PI_HUB_REAL_SYSTEMD=1 node test/systemd-smoke.mjs [--keep]
 *
 * 开关打开时 spawn `scripts/systemd-smoke.sh`（临时单元名 + 临时配置 + 随机端口），
 * 把它的退出码原样带回。脚本自己也认这个开关（缺省只打用法），所以两处口径一致。
 */
import path from "node:path";
import { spawn } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "scripts", "systemd-smoke.sh");

if (process.env.PI_HUB_REAL_SYSTEMD !== "1") {
  console.log("SKIP（需要 PI_HUB_REAL_SYSTEMD=1 与真实 user systemd）");
  process.exit(0);
}

// 脚本内部每步都有 timeout；这一层只是兜底（真 systemd 的 enable 偶尔会慢）。
const GUARD_MS = 300000;
const child = spawn("bash", [SCRIPT, ...process.argv.slice(2)], { cwd: ROOT, stdio: "inherit", env: process.env });
const guard = setTimeout(() => {
  console.error(`FAIL 冒烟脚本超过 ${GUARD_MS / 1000}s 没结束，SIGKILL`);
  child.kill("SIGKILL");
}, GUARD_MS);
guard.unref();

child.on("close", (code, signal) => {
  clearTimeout(guard);
  if (signal) {
    console.error(`FAIL 冒烟脚本被信号 ${signal} 结束`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
