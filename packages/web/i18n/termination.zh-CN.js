// 「消息意外终止 / 错误收尾」键表（user-todo-20261222 R5）：经典脚本（仿 `i18n/common.*.js` 等经典键表），
// 由 ESM 侧 `i18n.zh-CN.js` 副作用 import 消费（`globalThis` 取同一对象）；键集与 `termination.en.js` 逐键相等。
// 放新片段是因为主表已 799/800 行封顶（web-modules S2 800 行/模块），不往主表塞行。
globalThis.PIHUB_I18N_TERMINATION_ZH_CN = {
  "termination.aborted": "已中止：{message}",
  "termination.abortedNoMessage": "已中止（可能是误触 Esc 或被取消）",
  "termination.error": "意外中断：{message}",
  "termination.errorNoMessage": "意外中断（未返回错误详情）",
  "termination.length": "输出达到长度上限，回答已截断",
  "termination.lengthDetail": "输出达到长度上限：{message}",
};
