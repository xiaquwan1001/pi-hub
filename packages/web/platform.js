// web 端 L3 平台适配层统一出口（client-audit 20261224 03-platform-adapt §4 规则 3 对称门）：
// 渲染层/共享层只从这里拿平台能力语义；`platform-locale.js` 为兼容离线教程页以经典脚本加载（见该文件注释）。
// 统一出口同时保证 `test/web-modules.mjs` 的「无孤儿模块」：`platform-sw.js` 本轮尚未接入 app.js 调用点，
// 但作为 L3 面的一部分由 `i18n.js` 可达。
import "./platform-locale.js";

const platformLocale = globalThis.PIHUB_PLATFORM_LOCALE;

export const systemLanguages = platformLocale.systemLanguages;
export const resolveLocale = platformLocale.resolveLocale;
export { canShareFiles, shareFile, shareText, shareMarkdownText } from "./platform-share.js";
export { shellHasBridge, shellHasMethod, shellSecretRead, shellSecretWrite, shellTlsPins, shellSetTlsPins, shellSpeak, shellStopSpeak, shellShareText, shellShareMarkdown, shellShareFile, shellSetSecureScreen, shellTakePendingShare, shellBindIncomingShare } from "./platform-shell.js";
export { observeResize } from "./platform-observe.js";
export { registerServiceWorker } from "./platform-sw.js";
