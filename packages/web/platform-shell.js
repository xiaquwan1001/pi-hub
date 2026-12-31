// web 端 L3 薄壳桥适配（maintenance-slim-r2 T7/D10 切换前置）：`window.PiHubNative`（ShellBridge 的
// `@JavascriptInterface`）与 `window.PiHubShell`（shell-shim.js 语义垫片）访问**只在这里写一份**；
// 业务/渲染层只问语义（能不能写 Keystore / 分享 / 朗读 / 防截屏），不直接碰桥对象。
//
// 无桥（普通浏览器直连）时每个入口都返回 `null`/`false` 并保持原 web 行为；每个桥方法都先做
// `typeof ... === "function"` 能力探测（老薄壳缺方法按无桥回退），调用异常一律吞掉返回失败
// （桥调用失败不能把聊天页打崩）。
"use strict";

/** 薄壳桥对象（`window.PiHubNative`）：无 `window` / 无桥返回 null。 */
function bridge() {
  if (typeof window === "undefined") return null;
  const native = window.PiHubNative;
  return native && typeof native === "object" ? native : null;
}

/** 薄壳语义垫片（`window.PiHubShell`，`onPageFinished` 注入）：未就绪返回 null。 */
function shim() {
  if (typeof window === "undefined") return null;
  const shell = window.PiHubShell;
  return shell && typeof shell === "object" ? shell : null;
}

/** 当前薄壳是否激活（html.pihub-shell 由 shell-shim 在薄壳内注入）。 */
export function shellMobileActive() {
  return typeof document !== "undefined" && document.documentElement?.classList?.contains("pihub-shell") === true;
}

/** 桥是否在场（检测到 `window.PiHubNative`）。 */
export function shellHasBridge() {
  return bridge() !== null;
}

/** 薄壳 WebView 是否激活（shell-shim 在 `<html>` 上加 `.pihub-shell`；浏览器直连无）。 */
export function shellUiActive() {
  if (typeof document === "undefined") return false;
  return document.documentElement?.classList?.contains("pihub-shell") === true;
}

/** 薄壳空会话标题显示「Pi」（旧端口径）；浏览器保持「pi hub」不变。 */
export function shellDisplayTitle(text) {
  return shellUiActive() && text === "pi hub" ? "Pi" : text;
}

/** 系统深浅色：有桥返回 "dark"/"light"；无桥/老壳/异常返回 null（回退浏览器 prefers-color-scheme）。 */
export function shellSystemTheme() {
  const value = invoke("systemTheme", []);
  return value === "dark" || value === "light" ? value : null;
}

/**
 * 把 Web 主题模式（auto/light/dark）同步给薄壳：壳侧据此更新系统栏图标与窗口底色
 * （显式 light/dark 覆盖系统 uiMode；auto 交回壳跟随系统）。无桥/老壳/异常返回 false（no-op）。
 */
export function shellSetWebTheme(mode) {
  const normalized = mode === "light" || mode === "dark" ? mode : "auto";
  return invokeOk("setWebTheme", [normalized]);
}

/** 桥是否提供某个方法（`typeof` 能力探测；缺方法 = 老壳/浏览器，调用方走原路径）。 */
export function shellHasMethod(name) {
  const native = bridge();
  if (!native || typeof name !== "string") return false;
  try {
    return typeof native[name] === "function";
  } catch {
    return false;
  }
}

/** 调桥方法拿返回值；无桥/无方法/抛异常一律 undefined。 */
function invoke(name, args) {
  if (!shellHasMethod(name)) return undefined;
  try {
    return bridge()[name](...args);
  } catch {
    return undefined;
  }
}

/** 调桥的 void 方法：无异常即成功；无桥/无方法/抛异常返回 false。 */
function invokeOk(name, args) {
  if (!shellHasMethod(name)) return false;
  try {
    bridge()[name](...args);
    return true;
  } catch {
    return false;
  }
}

/** Keystore 读键：有桥返回字符串（空串=无值）；无桥/读失败返回 null（调用方回退原存储）。 */
export function shellSecretRead(key) {
  const value = invoke("secretRead", [String(key ?? "")]);
  return typeof value === "string" ? value : null;
}

/** Keystore 写键（空串=删键）。返回是否走成了桥（false ⇒ 调用方回退原存储）。 */
export function shellSecretWrite(key, value) {
  return invokeOk("secretWrite", [String(key ?? ""), String(value ?? "")]);
}

/** 主机 TLS pin（CSV）：有桥返回字符串（空串=无 pin）；无桥返回 null。 */
export function shellTlsPins(host) {
  const value = invoke("tlsPins", [String(host ?? "")]);
  return typeof value === "string" ? value : null;
}

/** 注册/清空主机 TLS pin（CSV，空=清空）；归一与校验由壳侧 TlsPin 做。返回是否走成了桥。 */
export function shellSetTlsPins(host, pinsCsv) {
  return invokeOk("setTlsPins", [String(host ?? ""), String(pinsCsv ?? "")]);
}

/** 薄壳 TTS 朗读（一次性整段文本，壳内自行分句）；无桥返回 false。 */
export function shellSpeak(text) {
  return invokeOk("speak", [String(text ?? "")]);
}

/** 停止薄壳 TTS 朗读；无桥返回 false。 */
export function shellStopSpeak() {
  return invokeOk("stopSpeak", []);
}

/**
 * 注册 TTS 播完回调（壳 `evaluateJavascript` → shim `_onSpeakDone` → 这里挂的 `shell.onSpeakDone`），
 * 返回取消函数。无桥（无 `window.PiHubShell`）时是 no-op；shim 晚于 boot 注入，所以同时听
 * `pihub:shell-ready`（同 `shellBindIncomingShare` 的竞态处理）。
 */
export function shellOnSpeakDone(handler) {
  if (typeof handler !== "function" || typeof window === "undefined") return () => {};
  const attach = () => {
    const shell = shim();
    if (shell) shell.onSpeakDone = handler;
  };
  attach();
  if (typeof window.addEventListener === "function") window.addEventListener("pihub:shell-ready", attach);
  return () => {
    if (typeof window.removeEventListener === "function") window.removeEventListener("pihub:shell-ready", attach);
    const shell = shim();
    if (shell && shell.onSpeakDone === handler) shell.onSpeakDone = null;
  };
}

/** 返回键已被 web 消费的约定返回值（薄壳 MainActivity.onBackPressed 只认这个字符串）。 */
export const SHELL_BACK_HANDLED = "handled";

/**
 * 注册返回键处理器（`PiHubShell.onBack`），返回取消函数。
 * 约定：handler 返回 `"handled"`（SHELL_BACK_HANDLED）⇒ 薄壳认为返回键已消费（关掉最上层、停留当前页）；
 * 其他任何返回 ⇒ 薄壳照旧走 WebView `history.back()` 或 `finish()`（现有弹层靠 history/popstate 关闭的链路不变）。
 * 竞态同 share/speak：shim 在 `onPageFinished` 才注入，这里同时听 `pihub:shell-ready`。
 */
export function shellBindBack(handler) {
  if (typeof handler !== "function" || typeof window === "undefined") return () => {};
  const attach = () => {
    const shell = shim();
    if (shell) shell.onBack = handler;
  };
  attach();
  if (typeof window.addEventListener === "function") window.addEventListener("pihub:shell-ready", attach);
  return () => {
    if (typeof window.removeEventListener === "function") window.removeEventListener("pihub:shell-ready", attach);
    const shell = shim();
    if (shell && shell.onBack === handler) shell.onBack = null;
  };
}

/** 纯文本系统分享（`ACTION_SEND text/plain`）；无桥返回 false。 */
export function shellShareText(text, title) {
  return invokeOk("shareText", [String(text ?? ""), String(title ?? "")]);
}

/** markdown 文件系统分享（壳落盘 cache/share + FileProvider chooser）；返回值 false = 失败。 */
export function shellShareMarkdown(filename, text) {
  return invoke("shareMarkdown", [String(filename ?? ""), String(text ?? "")]) === true;
}

/** 二进制文件系统分享（PNG 卡片 / HTML 导出等；base64 正文，MIME 白名单在壳侧）；false = 失败/不支持。 */
export function shellShareFile(filename, mime, base64Data) {
  return invoke("shareFile", [String(filename ?? ""), String(mime ?? ""), String(base64Data ?? "")]) === true;
}

/** 按页防截屏（FLAG_SECURE）：含令牌/凭据页面进入开、离开关；无桥 no-op。 */
export function shellSetSecureScreen(enabled) {
  return invokeOk("setSecureScreen", [enabled === true]);
}

/** 取一条待处理的外部分享：shim 的 pendingShares 优先，原生 `takePendingShare()` 兜底。无则 null。 */
export function shellTakePendingShare() {
  const shell = shim();
  if (shell && typeof shell.takePendingShare === "function") {
    try {
      const payload = shell.takePendingShare();
      if (payload) return payload;
    } catch {
      // 落到原生兜底
    }
  }
  const raw = invoke("takePendingShare", []);
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 一次排空上限：防止壳侧异常返回无穷多 pending 把页面卡死。 */
const SHARE_DRAIN_MAX = 8;

/**
 * 注册外部分享入回调（`PiHubShell.onShareIncoming`），返回取消函数。
 * 竞态：薄壳在 `onPageFinished` 才注入 shell-shim（此时 web app.js 已跑完 boot）⇒ 这里同时听
 * `pihub:shell-ready`，事件到就挂回调；若回调挂上前已有排队/待取的分享，用 `takePendingShare()` 排空。
 */
export function shellBindIncomingShare(handler) {
  if (typeof handler !== "function" || typeof window === "undefined") return () => {};
  const drain = () => {
    for (let i = 0; i < SHARE_DRAIN_MAX; i += 1) {
      const payload = shellTakePendingShare();
      if (!payload) return;
      handler(payload);
    }
  };
  const attach = () => {
    const shell = shim();
    if (shell) shell.onShareIncoming = handler;
    drain();
  };
  attach();
  if (typeof window.addEventListener === "function") window.addEventListener("pihub:shell-ready", attach);
  return () => {
    if (typeof window.removeEventListener === "function") window.removeEventListener("pihub:shell-ready", attach);
  };
}
