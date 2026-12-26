// 设置弹层「插件管理」面板（#settings-plugins）：主机已安装三段只读 + 搜索/安装/删除（operator 门）。
// 约束：只走 endpointPath 契约 id；渲染只用 textContent/value（不拼 innerHTML）；安装/删除二次确认；
// 旧服务端 404 / 未授权 403 诚实降级（保留只读三段 + 文案提示，不崩）。

import { $ } from "./state.js";
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t, tError } from "./i18n.js";
import { confirmDialog } from "./confirm-dialog.js";
import {
  pluginAdminDenied,
  pluginAdminErrorKey,
  pluginAdminUnsupported,
  pluginsHostCounts,
  pluginsHostGroups,
  pluginsInfoFromApi,
  pluginsSectionItems,
  pluginSearchResults,
  pluginsView,
} from "./model-plugins.js";

let info = null;
let loadingInfo = null;
let pending = false;
let unsupported = false;
let denied = false;
let query = "";
let results = null;
let status = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function setStatus(key, params = null) {
  status = key ? { key, params } : null;
}

function setStatusText(text) {
  status = text ? { text } : null;
}

function statusText() {
  if (!status) return "";
  if (typeof status.text === "string") return status.text;
  return t(status.key, status.params ?? undefined);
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

function applyOpError(err, fallbackKey) {
  if (pluginAdminDenied(err)) {
    denied = true;
    setStatus(null);
    return;
  }
  if (err instanceof RangeError || pluginAdminUnsupported(err)) {
    unsupported = true;
    setStatus(null);
    return;
  }
  const key = pluginAdminErrorKey(err?.code);
  if (key) {
    setStatus(key, { message: err?.message ?? "" });
    return;
  }
  setStatusText(t(fallbackKey, { message: tError(err) }));
}

async function refreshAfterMutation() {
  info = null;
  await ensureInfo();
}

async function runSearch(rawQuery) {
  const q = String(rawQuery ?? "").trim();
  query = q;
  if (pending) return;
  if (!q) {
    setStatus("pluginAdmin.errInvalidQuery");
    render();
    return;
  }
  pending = true;
  results = null;
  setStatus("pluginAdmin.searching");
  render();
  try {
    const data = await api(`${endpointPath("plugins-search")}?q=${encodeURIComponent(q)}`);
    results = pluginSearchResults(data);
    setStatus(results.length ? null : "pluginAdmin.searchEmpty");
  } catch (err) {
    results = null;
    applyOpError(err, "pluginAdmin.searchFailed");
  } finally {
    pending = false;
    render();
  }
}

async function installPlugin(item) {
  const source = item?.source ?? "";
  if (pending || !source) return;
  const installOk = await confirmDialog({
    message: t("pluginAdmin.installConfirm", { name: item?.name || source, source }),
    confirmLabel: t("pluginAdmin.install"),
  });
  if (!installOk) return;
  pending = true;
  setStatus("pluginAdmin.installing");
  render();
  try {
    const data = await api(endpointPath("plugins-install"), { method: "POST", body: { source } });
    setStatus("pluginAdmin.installed", { source: data?.source ?? source, action: data?.action ?? "?" });
    await refreshAfterMutation();
  } catch (err) {
    applyOpError(err, "pluginAdmin.installFailed");
  } finally {
    pending = false;
    render();
  }
}

async function removePlugin(row) {
  const source = row?.source ?? "";
  if (pending || !source) return;
  const removeOk = await confirmDialog({
    message: t("pluginAdmin.removeConfirm", { source }),
    confirmLabel: t("pluginAdmin.remove"),
    danger: true,
  });
  if (!removeOk) return;
  pending = true;
  setStatus("pluginAdmin.removing");
  render();
  try {
    const data = await api(endpointPath("plugins-remove"), { method: "POST", body: { source } });
    setStatus("pluginAdmin.removed", { source: data?.source ?? source, action: data?.action ?? "?" });
    await refreshAfterMutation();
  } catch (err) {
    applyOpError(err, "pluginAdmin.removeFailed");
  } finally {
    pending = false;
    render();
  }
}

function renderManage(host) {
  const form = el("form", "settings-origin-form plugin-search-form");
  form.setAttribute("autocomplete", "off");
  const input = document.createElement("input");
  input.id = "plugin-search-input";
  input.type = "text";
  input.spellcheck = false;
  const placeholder = t("pluginAdmin.searchPlaceholder");
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder);
  input.value = query;
  input.disabled = pending;
  const button = el("button", "btn", pending ? t("pluginAdmin.searching") : t("pluginAdmin.search"));
  button.id = "plugin-search-btn";
  button.type = "submit";
  button.disabled = pending;
  form.append(input, button);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    runSearch(input.value);
  });
  host.append(form);
  host.append(el("p", "hint small plugin-admin-hint", t("pluginAdmin.installHint")));
  if (status) host.append(el("p", "hint small plugin-admin-status", statusText()));
  if (!Array.isArray(results)) return;
  const list = el("ul", "plugin-list plugin-search-results");
  list.id = "plugin-search-results";
  list.setAttribute("aria-label", t("pluginAdmin.resultsLabel"));
  for (const item of results) {
    const li = el("li", "plugin-row");
    const main = el("div", "plugin-row-main");
    const kindLabel =
      item.kind === "github"
        ? t("pluginAdmin.kindGithub")
        : item.kind === "npm"
          ? t("pluginAdmin.kindNpm")
          : item.kind;
    const meta = [item.name, kindLabel, item.version].filter(Boolean).join(" · ");
    main.append(el("span", "plugin-row-name", meta || item.source));
    if (item.description) main.append(el("span", "plugin-row-meta", item.description));
    main.append(el("span", "plugin-row-meta", item.source));
    main.append(el("span", "plugin-row-meta", t("pluginAdmin.installMethod")));
    li.append(main);
    const install = el("button", "btn plugin-install-btn", pending ? t("pluginAdmin.installing") : t("pluginAdmin.install"));
    install.type = "button";
    install.disabled = pending;
    install.setAttribute("aria-label", t("pluginAdmin.installAria", { name: item.name || item.source }));
    install.setAttribute("data-plugin-source", item.source);
    install.addEventListener("click", () => installPlugin(item));
    li.append(install);
    list.append(li);
  }
  host.append(list);
}

function renderSections(host, view, manageDisabled) {
  for (const section of view.sections) {
    host.append(el("div", "settings-label small", t(section.titleKey)));
    if (section.id === "host") {
      renderHostSection(host, section, manageDisabled);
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
  const manageDisabled = unsupported || view?.legacy === true;
  const notices = [];
  if (view?.warningKey) notices.push(t(view.warningKey));
  if (unsupported) notices.push(t("pluginAdmin.oldServer"));
  if (denied) notices.push(t("pluginAdmin.needOperator"));
  for (const text of notices) host.append(el("p", "hint small plugin-admin-notice", text));
  if (!manageDisabled) renderManage(host);
  else if (status) host.append(el("p", "hint small plugin-admin-status", statusText()));
  if (view) renderSections(host, view, manageDisabled);
}

/** B-16 插件总览 + 管理面入口：读主机已安装/已加载清单；新端点缺失时降级只读。 */
export async function renderSettingsPlugins() {
  const host = $("settings-plugins-body");
  if (!host) return;
  if (!info) {
    host.textContent = t("settings.plugins.loading");
    await ensureInfo();
  }
  render();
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

function renderHostSection(host, section, manageDisabled) {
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
    li.append(main);
    if (row.removable && !manageDisabled) {
      const remove = el("button", "btn danger plugin-remove-btn", pending ? t("pluginAdmin.removing") : t("pluginAdmin.remove"));
      remove.type = "button";
      remove.disabled = pending;
      remove.setAttribute("aria-label", t("pluginAdmin.removeAria", { source: row.source }));
      remove.setAttribute("data-plugin-source", row.source);
      remove.addEventListener("click", () => removePlugin(row));
      li.append(remove);
    }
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
