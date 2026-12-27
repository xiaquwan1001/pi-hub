// 「插件总览」键表（plugin-admin）：经典脚本（仿 `i18n/pi-config.zh-CN.js`），
// 由 ESM 侧 `i18n.zh-CN.js` 副作用 import 消费（`globalThis` 取同一对象）；键集与 `plugin-admin.en.js` 逐键相等。
// web 只读展示 pi 宿主已装载资源；插件安装/删除归 pi CLI/插件生态（不在 hub 定义插件能力或写操作 UI）。
globalThis.PIHUB_I18N_PLUGIN_ADMIN_ZH_CN = {
  "settings.category.gateway": "模型网关",
  "settings.plugins.manageHint": "插件安装/删除请在主机用 pi CLI（如 `pi install`）管理；这里只读展示 pi 宿主已装载资源。",
  "settings.plugins.installedPlugins": "pi install 插件",
  "settings.plugins.localExtensions": "本地扩展（extensions 目录）",
  "settings.plugins.npmPackages": "npm 直接装包（依赖/库，只读）",
  "settings.plugins.summary": "pi install 插件 {plugins} 个 · 本地扩展 {extensions} 个 · npm 直接装包 {npm} 个（不计入插件数）",
  "settings.plugins.hasPiManifest": "含 pi 清单（未加入 settings.packages）",
  "settings.plugins.npmLibrary": "普通 npm 包/库",
  "settings.plugins.npmNote": "npm 直接装的包/依赖只读展示：不是 pi install 插件，不计入插件数，也不能在这里删除。"
};
