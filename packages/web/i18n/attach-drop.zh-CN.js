// 「拖拽/多选附件」键表（user-todo-20261221-r3 web-ui）：经典脚本（仿 `i18n/rewind.*.js`），
// 由 ESM 侧 `i18n.zh-CN.js` 副作用 import 消费（`globalThis` 取同一对象）；键集与 `attach-drop.en.js` 逐键相等。
// 只放新增键（既有配额/上传错误键 `attach.reject.*` / `composer.uploadFailed` 原样复用，不搬不复制）。
globalThis.PIHUB_I18N_ATTACH_DROP_ZH_CN = {
  "composer.dropHint": "松开添加附件",
  "composer.dropSub": "支持图片与文档；文件夹会被忽略",
  "composer.dropDirIgnored": "已忽略 {count} 个文件夹：只能拖入文件",
  "composer.batchMoreFailed": "另有 {count} 个文件未添加",
};
