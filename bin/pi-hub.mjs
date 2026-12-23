#!/usr/bin/env node
// bin/pi-hub.mjs —— 薄壳：argv 归一 + 命令表查表 + 错误兜底 + 通用升级提示挂点。
//
// 每条命令的实现都在 src/cli/<name>.mjs 并导出 `run(ctx)`；ctx 由这里构造
// （argv / flag() / has() / CONFIG_DIR / PORT / HOST / HUB_VERSION / SELF_ENTRY / noticeUpdate）。
// 这里**不放业务**，也不许再长出第二条大 if 链（命令面契约见 .pi/plans/cli-r1/PLAN.md §2）。
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const SELF_ENTRY = fileURLToPath(import.meta.url);
const HUB_VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8").trim()).version;
const argv = process.argv.slice(2);

/**
 * 对外命令表（顺序即帮助里的顺序）。
 * `src/help-text.mjs` 的 COMMAND_NAMES 必须与这里的键完全一致（gate 断言 A1/A7）。
 */
const PUBLIC_COMMANDS = {
  status: () => import("../src/cli/status.mjs"),
  start: () => import("../src/cli/start.mjs"),
  restart: () => import("../src/cli/restart.mjs"),
  stop: () => import("../src/cli/stop.mjs"),
  web: () => import("../src/cli/web.mjs"),
  token: () => import("../src/cli/token.mjs"),
  update: () => import("../src/cli/update.mjs"),
  install: () => import("../src/cli/install.mjs"),
  uninstall: () => import("../src/cli/uninstall.mjs"),
};
/**
 * internal：给 systemd 用（`serve` 是 pi-hub.service 的 ExecStart）。
 * 照常可执行，但不进 `-h`、也不给 `--help <name>` 文案。
 */
const INTERNAL_COMMANDS = {
  serve: () => import("../src/cli/serve.mjs"),
};
const INTERNAL_NOTICE = "（internal：给 systemd 用，日常请用 pi-hub start）";

/** 带值的 flag：argv 归一（`pi-hub --port 6790` = status，不是「命令 6790」）要跳过它们的值。 */
const VALUE_FLAGS = new Set([
  "--port",
  "--host",
  "--ttl",
  "--since",
  "--approve",
  "--deny",
  "--revoke",
  "--config",
  "--max-live",
  "--tls-cert",
  "--tls-key",
  "--account",
  "--issuer",
  "--verify",
  "--resume-sessions",
  "--skip-sessions",
  "--resume-prompt",
  "--auto-update-boot",
  "--auto-update-idle",
  "--auto-update-at",
  "--auto-update-idle-minutes",
]);

/**
 * 目标命令 = 第一个「不是 flag、也不是某个带值 flag 的值」的词；没有就是 null（= status）。
 * 用户实测：`pi-hub` 什么都不带就起服务，端口被占时只看到一段报错 —— 所以裸跑 = status。
 */
function findCommand() {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return null;
}

/**
 * 取 `--name value` 或 `--name=value` 的值。
 * 找不到、或下一个 token 也是 flag（以 `-` 开头）都返回 fallback：
 * 否则 `pi-hub status --port` 会把末尾的 undefined 变成 `NaN` 伪地址。
 */
const flag = (name, fallback) => {
  const inline = argv.find((a) => a.startsWith(`${name}=`));
  if (inline !== undefined) return inline.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i < 0) return fallback;
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("-")) return fallback;
  return next;
};

const has = (name) => argv.includes(name) || argv.some((a) => a.startsWith(`${name}=`));

const wantsHelp = argv.some((a) => a === "-h" || a === "--help");
const wantsVersion = argv.some((a) => a === "-v" || a === "--version");

/**
 * `-h` / `--help` 必须在命令解析之前拦截：裸跑 = status，但 `pi-hub -h` 只是想看说明。
 * 单命令帮助只对外命令表给出；internal 命令（serve）与已删旧名一律「没有这个命令的帮助」。
 */
if (wantsHelp) {
  const { generalHelp, commandHelp } = await import("../src/help-text.mjs");
  const rawTarget = findCommand();
  const text = rawTarget === null ? generalHelp(HUB_VERSION) : commandHelp(rawTarget);
  if (text === null) {
    console.error(`没有这个命令的帮助：${rawTarget} —— 用 pi-hub -h 看全部命令。`);
    console.log(generalHelp(HUB_VERSION));
    process.exit(2);
  }
  console.log(text);
  process.exit(0);
}

/**
 * `-v` / `--version` 在**任何**配置/端口解析之前拦截：版本号只读 package.json。
 * 本机有两套 node 前缀（PATH 上的 pi-hub 可能是旧版），所以版本行必须带上
 * 「这份文件在哪 + 哪个 node 在跑它」—— 否则「升了却没生效」无从判断。
 */
if (wantsVersion) {
  console.log(`pi-hub ${HUB_VERSION}`);
  console.log(`entry  ${SELF_ENTRY}`);
  console.log(`node   ${process.version} (${process.execPath})`);
  process.exit(0);
}

const rawCommand = findCommand();
const name = rawCommand ?? "status";
const loader = PUBLIC_COMMANDS[name] ?? INTERNAL_COMMANDS[name] ?? null;
if (loader === null) failUnknown(name);

/**
 * 对外命令的 `--port` 统一在这里校验（1..65535 的整数）：
 * 缺值（`status --port`）与 `--port abc` / `--port 99999` 都 exit 2，
 * 不让下游把 NaN/越界端口打成伪地址。internal 的 serve 不走这一层（serve --port 0 有用）。
 */
function checkPort(raw) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`pi-hub ${name}: --port 需要 1..65535 的整数（收到 ${raw === undefined ? "空" : raw}）`);
    process.exit(2);
  }
}
function checkPortFlag() {
  const inline = argv.find((a) => a.startsWith("--port="));
  if (inline !== undefined) {
    checkPort(inline.slice("--port=".length));
    return;
  }
  const i = argv.indexOf("--port");
  if (i < 0) return;
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("-")) {
    console.error(`pi-hub ${name}: --port 需要一个 1..65535 的端口号`);
    process.exit(2);
  }
  checkPort(next);
}
if (PUBLIC_COMMANDS[name]) checkPortFlag();

/**
 * `--no-auth` 必须在 config.mjs 求值之前落到 env。
 * ESM 静态 import 先于模块体执行，旧写法（import 之后再 `process.env.PI_HUB_NO_AUTH = "1"`）
 * 永远晚一步 —— `AUTH_DISABLED` 在 config.mjs 里已经定死，flag 等于空转。
 * 所以这里先扫 argv，再动态 import 全部依赖；只有 serve 读这个 flag。
 */
if (name === "serve" && has("--no-auth")) process.env.PI_HUB_NO_AUTH = "1";
// internal 命令的第一行 stderr：说明它不是日常入口（stdout 留给 banner / JSON）。
if (INTERNAL_COMMANDS[name]) console.error(INTERNAL_NOTICE);

const ctx = {
  command: name,
  argv,
  flag,
  has,
  HUB_VERSION,
  SELF_ENTRY,
  noticeUpdate: (options) => noticeUpdate(ctx, options),
};
try {
  const { CONFIG_DIR, PORT, HOST } = await import("../src/config.mjs");
  Object.assign(ctx, { CONFIG_DIR, PORT, HOST });
} catch (err) {
  console.error(`pi-hub ${name}: 读配置失败：${err.message}`);
  process.exit(1);
}

try {
  const mod = await loader();
  const code = await mod.run(ctx);
  if (typeof code === "number") process.exit(code);
} catch (err) {
  // 用户可见的只有一行结论 + 下一步；栈默认不刷屏（`PI_HUB_DEBUG=1` 才展开）。
  // 2026-12-12 现场：`pi-hub stop` 的交互确认抛 ReferenceError，用户看到的是整段栈，
  // 既不知道「怎么关」也不知道「这是 bug」——错误兜底必须给可执行的出路。
  const message = err?.message ?? String(err);
  console.error(`pi-hub ${name} 失败：${message}`);
  if (process.env.PI_HUB_DEBUG === "1") {
    console.error(err?.stack ?? err);
  } else {
    console.error(`  排查：PI_HUB_DEBUG=1 pi-hub ${name} 重跑可看完整栈；pi-hub status 看服务是否在跑；pi-hub status --doctor 做自检。`);
    if (name === "stop" || name === "restart") {
      console.error(`  确认要${name === "stop" ? "停止" : "重启"}（会打断活跃会话）可加 --yes；只看会打断谁用 --dry-run。`);
    }
  }
  process.exit(1);
}

/**
 * 通用升级提示挂点（契约 §3.3）—— 每条对外命令成功收尾前最后调它，**不许拖慢命令**：
 * 热缓存（< 1 h）只有一次读文件；冷缓存由实现在后台 detached 刷新，本次不打印。
 * 抑制条件在这里统一：非 TTY / PI_HUB_NO_UPDATE_CHECK=1 / `--json`；`token` 传 {toStderr:true}
 * （它的 stdout 只放令牌）。
 *
 * 契约给 lane update：`src/update-cache.mjs` 导出
 *   `async function cliUpdateNotice({ entry }) → string|null`   一行「有新版 vA → vB；升级：pi-hub update」
 *   `async function serveUpdateNotice({ entry }) → string[]`    serve banner 用（src/cli/serve.mjs 已接）
 */
async function noticeUpdate(current, { toStderr = false, json = false } = {}) {
  if (json || current.has("--json")) return;
  if (process.env.PI_HUB_NO_UPDATE_CHECK === "1") return;
  if (!process.stdout.isTTY) return;
  let line = null;
  try {
    const mod = await import("../src/update-cache.mjs");
    if (typeof mod.cliUpdateNotice === "function") line = await mod.cliUpdateNotice({ entry: SELF_ENTRY });
  } catch {
    return; // lane update 未落地 / 缓存读不了：提示是可选的，绝不因此让命令失败
  }
  if (!line) return;
  (toStderr ? console.error : console.log)(line);
}

/** 编辑距离（拿去猜命令笔误；命令表很短，O(n·m) 无所谓）。 */
function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/** 未知命令（含全部被删的旧名/别名）：建议只来自对外命令表，exit 2。 */
function failUnknown(command) {
  const names = Object.keys(PUBLIC_COMMANDS);
  const guess = names.map((candidate) => ({ name: candidate, d: editDistance(command, candidate) })).sort((x, y) => x.d - y.d)[0];
  const hint = guess && guess.d <= 2 ? `\n提示: 你可能是想 \`pi-hub ${guess.name}\`。` : "";
  console.error(
    `unknown command: ${command}${hint}\nusage: pi-hub [${names.join("|")}] [--port N] [--host H]\n` +
      "  看全部命令与常见场景：pi-hub -h（本机自用 / 局域网手机连 / 外网安全接入）",
  );
  process.exit(2);
}
