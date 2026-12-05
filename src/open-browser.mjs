// 打开系统默认浏览器：把「用哪个命令、参数怎么拼」抽成纯函数，便于单测（本模块不 spawn）。
//
// 为什么单独一个模块：`pi-hub web` 要「一条命令 = 起服务 + 打开带一次性码的网页」，
// 而「怎么开浏览器」是唯一与平台强相关、又不该把 bin/pi-hub.mjs 变成巨型 switch 的一段。
// 三个平台的口径（xdg-open / open / cmd start）在 test/open-browser.mjs 里锁死。

/**
 * 平台对应的 opener。
 * Windows 的 `start` 是 cmd 内建命令，第一个参数会被当成窗口标题 —— 必须先塞一个空标题。
 */
export function openerFor(platform = process.platform) {
  if (platform === "darwin") return { command: "open", args: [] };
  if (platform === "win32") return { command: "cmd", args: ["/c", "start", ""] };
  return { command: "xdg-open", args: [] };
}

/** opener 的完整 argv（opener 自身参数 + URL），顺序即 spawn 的参数顺序。 */
export function openerArgs(url, platform = process.platform) {
  const { args } = openerFor(platform);
  return [...args, String(url)];
}
