// 设置弹层「插件」面板（#settings-plugins）：只读展示 pi 宿主资源清单（plugins + extensions 端点）。
// 约束：只走 endpointPath 契约 id；渲染只用 textContent/value（不拼 HTML）；旧服务端缺 plugins 端点时诚实降级；
// 插件安装/删除归 pi CLI/插件生态，web 不提供搜索/安装/删除写操作 UI，也不定义插件能力 schema。

import { $ } from "./state.js";
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import {
  pluginsHostCounts,
  pluginsHostGroups,
  pluginsInfoFromApi,
  pluginsSectionItems,
  pluginsView,
} from "./model-plugins.js";

let info = null;
let loadingInfo = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

async function fetchPluginsInfo() {
  let plugins = null;
  let extensions = null;
  try {
    plugins = await api(endpointPath("plugins")).catch(() => null);
  } catch {
    plugins = null;
  }
  try {
    extensions = await api(endpointPath("extensions")).catch(() => null);
  } catch {
    extensions = null;
  }
  info = pluginsInfoFromApi(plugins, extensions);
  return info;
}

async function ensureInfo() {
  if (info) return info;
  if (!loadingInfo) {
    loadingInfo = fetchPluginsInfo().finally(() => {
      loadingInfo = null;
    });
  }
  return loadingInfo;
}

function renderHostGroup(host, titleKey, rows, fillRow) {
  if (!rows.length) return;
  host.append(el("div", "settings-label small", `${t(titleKey)} · ${rows.length}`));
  const list = el("ul", "plugin-list plugin-host-list");
  for (const row of rows) {
    const li = el("li", "plugin-row");
    fillRow(li, row);
    list.append(li);
  }
  host.append(list);
}

function renderHostSection(host, section) {
  if (section.oldServerUnknown) {
    host.append(el("p", "hint small", t("settings.plugins.unknown")));
    return;
  }
  const groups = pluginsHostGroups(info);
  const counts = pluginsHostCounts(info);
  const total = groups.plugins.length + groups.extensions.length + groups.npmPackages.length;
  if (total === 0) {
    host.append(el("p", "hint small", t("settings.plugins.empty")));
    return;
  }
  host.append(
    el(
      "p",
      "hint small plugin-host-summary",
      t("settings.plugins.summary", { plugins: counts.plugins, extensions: counts.extensions, npm: counts.npmPackages }),
    ),
  );
  renderHostGroup(host, "settings.plugins.installedPlugins", groups.plugins, (li, row) => {
    const main = el("div", "plugin-row-main");
    main.append(el("span", "plugin-row-name", row.name));
    if (row.source && row.source !== row.name) main.append(el("span", "plugin-row-meta", row.source));
    else if (row.path && row.path !== row.name) main.append(el("span", "plugin-row-meta", row.path));
    li.append(main);
  });
  renderHostGroup(host, "settings.plugins.localExtensions", groups.extensions, (li, row) => {
    const main = el("div", "plugin-row-main");
    main.append(el("span", "plugin-row-name", row.name));
    if (row.path && row.path !== row.name) main.append(el("span", "plugin-row-meta", row.path));
    li.append(main);
  });
  renderHostGroup(host, "settings.plugins.npmPackages", groups.npmPackages, (li, row) => {
    const main = el("div", "plugin-row-main");
    main.append(el("span", "plugin-row-name", row.name));
    const meta = [
      row.version ? `v${row.version}` : "",
      row.hasPiManifest ? t("settings.plugins.hasPiManifest") : t("settings.plugins.npmLibrary"),
    ]
      .filter(Boolean)
      .join(" · ");
    if (meta) main.append(el("span", "plugin-row-meta", meta));
    li.append(main);
  });
  if (groups.npmPackages.length) {
    host.append(el("p", "hint small plugin-npm-note", t("settings.plugins.npmNote")));
  }
}

function renderSections(host, view) {
  for (const section of view.sections) {
    host.append(el("div", "settings-label small", t(section.titleKey)));
    if (section.id === "host") {
      renderHostSection(host, section);
      continue;
    }
    const body = el("p", "hint small");
    const items = pluginsSectionItems(info, section.id);
    body.textContent = section.empty ? t("settings.plugins.empty") : section.oldServerUnknown ? t("settings.plugins.unknown") : items.join(", ");
    host.append(body);
  }
}

function render() {
  const host = $("settings-plugins-body");
  if (!host) return;
  host.textContent = "";
  const view = info ? pluginsView(info) : null;
  if (view?.warningKey) host.append(el("p", "hint small plugin-admin-notice", t(view.warningKey)));
  host.append(el("p", "hint small plugin-admin-hint", t("settings.plugins.manageHint")));
  if (view) renderSections(host, view);
}

/** 插件总览（只读）：读主机已安装/已加载清单；旧端点缺失时降级提示。 */
export async function renderSettingsPlugins() {
  const host = $("settings-plugins-body");
  if (!host) return;
  if (!info) {
    host.textContent = t("settings.plugins.loading");
    await ensureInfo();
  }
  render();
}
