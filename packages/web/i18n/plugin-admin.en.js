// "Plugin inventory" key table (plugin-admin): classic script (same shape as `i18n/pi-config.en.js`),
// consumed by `i18n.en.js` via side-effect import; keys match `plugin-admin.zh-CN.js` one-to-one.
// The web thin shell only shows a read-only view of host-loaded pi resources; install/remove belongs to the pi CLI/plugin ecosystem.
globalThis.PIHUB_I18N_PLUGIN_ADMIN_EN = {
  "settings.category.gateway": "Model gateway",
  "settings.plugins.manageHint": "Install/remove plugins with the pi CLI on the host (e.g. `pi install`); this view only lists pi host resources read-only.",
  "settings.plugins.installedPlugins": "pi install plugins",
  "settings.plugins.localExtensions": "Local extensions (extensions dir)",
  "settings.plugins.npmPackages": "npm-installed packages (deps/libs, read-only)",
  "settings.plugins.summary": "pi install plugins {plugins} · local extensions {extensions} · npm-installed packages {npm} (not counted as plugins)",
  "settings.plugins.hasPiManifest": "has pi manifest (not in settings.packages)",
  "settings.plugins.npmLibrary": "plain npm package/library",
  "settings.plugins.npmNote": "npm-installed packages/dependencies are read-only here: they are not pi install plugins, are not counted as plugins, and cannot be removed here."
};
