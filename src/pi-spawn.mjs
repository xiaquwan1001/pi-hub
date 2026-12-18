/**
 * 跨平台启动/终止 pi 子进程 —— hub 里凡是要 exec pi 的地方都走这一层。
 *
 * 两个只在 Windows 上出现、POSIX 上看不见的坑：
 *
 * 1) **npm 装出来的 `pi` 是 `pi.cmd`（批处理 shim），Node 的 spawn 不能直接执行 .cmd/.bat**
 *    （`spawn EINVAL`，不存在「找不到文件」这种好看点的报错）。必须 `/d /s /c` 交给 cmd.exe。
 *    这里按 Windows 命令行解析规则逐个参数加引号，并开 windowsVerbatimArguments，
 *    不让 Node 再套一层引号（否则 `""C:\...\pi.cmd""` 之类的双重转义 cmd 会吃掉）。
 *    显式给成 `.exe`（例如 `PI_HUB_PI_BIN=C:\nodejs\node.exe`）时仍然直连，不经 shell。
 *
 * 2) **Windows 没有 SIGTERM 语义，`child.kill()` 只杀直接子进程**：pi 自己起的子进程
 *    （bash 工具、subagent、LSP）会变成孤儿。`taskkill /T` 才能带走整棵树。
 *    非 Windows 上保持单进程 dispatch，信号原样转发。
 *
 * 这一层只回答「怎么起、怎么杀」，不重试、不改参数（参数仍由 pi-args.mjs 给）。
 */
import { execFile } from "node:child_process";

/** cmd.exe 会解释的字符：命中的参数必须整段加引号。 */
const CMD_META = /[\s"&|<>^()]/;

/**
 * 按 MSVCRT 的命令行切分规则给单个参数加引号。
 *
 * 规则：引号前的 2n 个反斜杠 → n 个反斜杠 + 引号定界；行尾的反斜杠要翻倍，
 * 否则它会转义收尾的引号。只有命中 CMD_META 或在行尾时才需要动它。
 *
 * @param {unknown} arg
 * @returns {string}
 */
export function quoteCmdArg(arg) {
  const text = String(arg ?? "");
  if (text === "") return '""';
  const needsQuotes = CMD_META.test(text) || text.endsWith("\\");
  if (!needsQuotes) return text;
  const escaped = text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/** 显式是指向可执行文件的路径（.exe/.com）时直连，其余（含裸命令名）在 Windows 上走 cmd.exe。 */
function isDirectExecutable(piBin) {
  return /\.(exe|com)$/i.test(String(piBin));
}

/**
 * 组装 spawn 的 (file, args, options)。
 *
 * @param {string} piBin  `PI_HUB_PI_BIN` / 默认 `pi`
 * @param {string[]} args pi 的参数（pi-args.mjs 生成）
 * @param {{platform?:string, comspec?:string}} [opts] platform/comspec 只为单测注入
 * @returns {{file:string, args:string[], options:{windowsVerbatimArguments?:boolean}, viaShell:boolean}}
 */
export function piSpawnSpec(piBin, args = [], opts = {}) {
  const platform = opts.platform ?? process.platform;
  const list = args.map((a) => String(a));
  if (platform !== "win32" || isDirectExecutable(piBin)) {
    return { file: piBin, args: list, options: {}, viaShell: false };
  }
  const comspec = opts.comspec ?? process.env.ComSpec ?? "cmd.exe";
  const line = [quoteCmdArg(piBin), ...list.map(quoteCmdArg)].join(" ");
  // /d 跳过 AutoRun 注册表钩子；/s 让 cmd 只剥掉最外层一对引号（否则首尾引号会被当成
  // 命令自身的定界符而错位）；整行再套一对引号是 /s 的标准用法。
  return {
    file: comspec,
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { windowsVerbatimArguments: true },
    viaShell: true,
  };
}

/**
 * 会话/一次性 pi 子进程的进程组选项。
 *
 * POSIX 上 `detached: true` 让子进程成为新进程组组长（pgid = pid），`killChildTree` 才能用
 * `process.kill(-pid)` 把 pi 派生的工具子进程（gradle daemon、headless 浏览器、subagent 等）
 * 连同直接子进程一起收掉；否则它们会变成 ppid=1 的孤儿但仍留在 hub service cgroup 里。
 * Windows 没有进程组信号，保持 `taskkill /T` 口径，`detached` 会多开控制台，故不开。
 *
 * @param {string} [platform]
 * @returns {{detached:boolean}}
 */
export function processGroupSpawnOptions(platform = process.platform) {
  return { detached: platform !== "win32" };
}

/**
 * 终止一个 pi 子进程（连同它的子进程树）。
 *
 * POSIX：先按进程组杀（子进程以 `processGroupSpawnOptions()` 的 detached 启动时 pgid=pid，
 * 负 pid 连同后代一起收）；再兜底 `child.kill`，覆盖未 detached 的调用方 / 组长已退但组员还在。
 * Windows：`taskkill /T` 带走整棵树。
 *
 * @param {import("node:child_process").ChildProcess|null|undefined} child
 * @param {{force?:boolean, platform?:string}} [opts] force=false 先礼后兵（bash→SIGTERM，
 *   Windows→taskkill /T 不带 /F）；force=true 立刻硬杀（bash→SIGKILL，Windows→/T /F）。
 */
export function killChildTree(child, opts = {}) {
  const pid = child?.pid;
  const platform = opts.platform ?? process.platform;
  const force = opts.force === true;
  if (!pid) {
    try {
      child?.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      // 已经退出
    }
    return;
  }
  if (platform !== "win32") {
    const signal = force ? "SIGKILL" : "SIGTERM";
    // 进程组回收是主路径：即使直接子进程已经退出，只要同组后代还在，组长 pid 仍是有效 pgid。
    try {
      process.kill(-pid, signal);
    } catch {
      // 进程组不存在（未 detached 或已全部退出）：交给下面的直接子进程兜底
    }
    try {
      child.kill(signal);
    } catch {
      // 已经退出
    }
    return;
  }
  // Windows：没有信号可发，只能 taskkill。/T 带走整棵树，/F 是 TerminateProcess（≈SIGKILL）。
  // 不带 /F 时 taskkill 发 WM_CLOSE，Node 子进程没有消息循环 → 通常要等 force 那一步。
  const argv = ["/pid", String(pid), "/T"];
  if (force) argv.push("/F");
  try {
    execFile("taskkill", argv, { windowsHide: true }, () => {
      /* pid 已消失 / 无权限：都不影响调用方，force 分支会再补一刀 */
    });
  } catch {
    // execFile 同步抛出（例如 taskkill 不可用）时退化成只杀直接子进程
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}
