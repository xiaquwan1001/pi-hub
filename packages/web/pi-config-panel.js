// 模型与网关配置面板（client-pi-config-r1）：原生 pi 的 models.json / auth.json 脱敏摘要与网关 URL/key 写回。
// 入口：设置弹层「模型与网关」按钮（#btn-pi-config）；面板 #pi-config-panel 由本模块建行/填表。
// 约束：所有渲染走 textContent/value（不拼 innerHTML）；key 输入框始终空白、type=password、
// 不进 localStorage/history/console/错误文案；不调用任何登录端点（OAuth 区只读说明，无可点按钮）。

import { $ } from "./state.js";
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t, tError } from "./i18n.js";
import { buildGatewayRequest, piConfigSummary } from "./model-pi-config.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";

let latestRev = null;
let currentSummary = null;
let selectedProviderId = null;
let loaded = false;

function clear(el) {
  if (el) el.textContent = "";
}

function line(container, text, className = "") {
  if (!container) return null;
  const div = document.createElement("div");
  if (className) div.className = className;
  div.textContent = text;
  container.append(div);
  return div;
}

function setDegrade(message) {
  const el = $("pi-config-degrade");
  if (!el) return;
  el.textContent = message ?? "";
  el.hidden = !message;
}

function setStatus(message) {
  const el = $("pi-config-status");
  if (el) el.textContent = message ?? "";
}

function clearErrors() {
  const box = $("pi-config-errors");
  if (!box) return;
  box.textContent = "";
  box.hidden = true;
}

function showErrorText(text) {
  const box = $("pi-config-errors");
  if (!box) return;
  box.textContent = "";
  line(box, text, "pi-config-error-line");
  box.hidden = false;
}

function showErrorKeys(keys) {
  const box = $("pi-config-errors");
  if (!box) return;
  box.textContent = "";
  for (const key of keys) line(box, t(key), "pi-config-error-line");
  box.hidden = keys.length === 0;
}

function setFormVisible(visible) {
  const form = $("pi-config-form");
  if (form) form.hidden = !visible;
}

function rowById(id) {
  if (!currentSummary?.available || !id) return null;
  return currentSummary.rows.find((row) => row.id === id) ?? null;
}

function keyPlaceholderFor(row) {
  const state = row?.keyState ?? "unknown";
  if (state === "configured") return t("piConfig.keyPlaceholderConfigured");
  if (state === "missing") return t("piConfig.keyPlaceholderMissing");
  return t("piConfig.keyPlaceholderUnknown");
}

/** 按当前 provider 输入同步「内置/自定义」字段显隐、key 占位符与保存按钮可用性。 */
function updateFormFields({ prefill = false } = {}) {
  const providerId = $("pi-config-provider")?.value.trim() ?? "";
  const row = rowById(providerId);
  const isCustom = !row || row.kind === "custom";
  const apiGroup = $("pi-config-api-group");
  const modelsGroup = $("pi-config-models-group");
  if (apiGroup) apiGroup.hidden = !isCustom;
  if (modelsGroup) modelsGroup.hidden = !isCustom;

  const kindEl = $("pi-config-kind");
  if (kindEl) {
    if (!row) kindEl.textContent = t("piConfig.kindNewCustom");
    else kindEl.textContent = row.kind === "custom" ? t("piConfig.kindCustom") : t("piConfig.kindBuiltin");
  }

  const keyInput = $("pi-config-apikey");
  if (keyInput) keyInput.placeholder = keyPlaceholderFor(row);

  const keyHint = $("pi-config-key-hint");
  if (keyHint) {
    keyHint.textContent = row && row.keySource !== "none" ? t("piConfig.keySourceLine", { source: row.keySource }) : "";
  }

  const readonly = Boolean(row && row.writable !== true);
  const saveBtn = $("btn-pi-config-save");
  if (saveBtn) saveBtn.disabled = readonly;
  const readonlyHint = $("pi-config-readonly");
  if (readonlyHint) readonlyHint.hidden = !readonly;

  if (prefill) {
    const baseInput = $("pi-config-baseurl");
    if (baseInput) baseInput.value = row?.baseUrl ?? "";
    const apiInput = $("pi-config-api");
    if (apiInput) apiInput.value = isCustom ? (row?.api ?? "") : "";
    const modelsInput = $("pi-config-models");
    if (modelsInput) modelsInput.value = "";
  }
}

function refreshActiveRow() {
  const list = $("pi-config-providers");
  if (!list) return;
  for (const el of list.querySelectorAll(".pi-provider-row")) {
    el.classList.toggle("active", el.dataset.providerId === selectedProviderId);
  }
}

function renderSummary(summary) {
  const list = $("pi-config-providers");
  const defaultsEl = $("pi-config-defaults");
  const warningsEl = $("pi-config-warnings");
  clear(list);
  clear(defaultsEl);
  clear(warningsEl);
  if (!summary.available) return;

  if (defaultsEl) {
    const { provider, model } = summary.defaults;
    defaultsEl.textContent =
      provider || model
        ? t("piConfig.defaultsLine", { provider: provider || "-", model: model || "-" })
        : t("piConfig.defaultsNone");
  }

  if (!list) return;
  if (!summary.rows.length) {
    line(list, t("piConfig.providersEmpty"), "hint small");
  } else {
    for (const row of summary.rows) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn pi-provider-row";
      btn.dataset.providerId = row.id;
      if (row.id === selectedProviderId) btn.classList.add("active");

      const title = document.createElement("span");
      title.className = "pi-provider-title";
      title.textContent = row.name === row.id ? row.id : `${row.name} (${row.id})`;
      btn.append(title);

      const meta = document.createElement("span");
      meta.className = "hint small";
      const parts = [
        row.kind === "custom" ? t("piConfig.kindCustom") : t("piConfig.kindBuiltin"),
        row.baseUrl || "-",
        t("piConfig.rowModels", { count: row.modelsCount }),
        t(row.keyLabelKey),
      ];
      if (summary.defaults.provider === row.id) parts.unshift(t("piConfig.rowDefault"));
      meta.textContent = parts.join(" · ");
      btn.append(meta);

      btn.addEventListener("click", () => selectProvider(row.id));
      list.append(btn);
    }
  }

  if (warningsEl) {
    for (const warning of summary.warnings) {
      line(warningsEl, t("piConfig.warningLine", { message: warning }), "hint small");
    }
  }
}

function clearFormSecrets() {
  const keyInput = $("pi-config-apikey");
  if (keyInput) keyInput.value = "";
  const clearBox = $("pi-config-clearkey");
  if (clearBox) clearBox.checked = false;
}

function selectProvider(id) {
  selectedProviderId = id ?? "";
  const providerInput = $("pi-config-provider");
  if (providerInput) providerInput.value = selectedProviderId;
  clearFormSecrets();
  clearErrors();
  updateFormFields({ prefill: true });
  refreshActiveRow();
}

/** 读取摘要并重绘（403 → 授权提示，404 → 旧服务端提示，其余 loadFailed；任何失败都不显示可编辑表单）。 */
async function loadPiConfigPanel(opts = {}) {
  const keepError = typeof opts.keepError === "string" ? opts.keepError : "";
  const preferred = typeof opts.selectProvider === "string" && opts.selectProvider.trim()
    ? opts.selectProvider.trim()
    : ($("pi-config-provider")?.value.trim() || selectedProviderId || "");
  setDegrade("");
  clearErrors();
  setFormVisible(false);
  clearFormSecrets();
  setStatus(t("piConfig.loading"));
  try {
    const data = await api(endpointPath("pi-model-config-get"));
    const summary = piConfigSummary(data);
    currentSummary = summary;
    latestRev = typeof data?.rev === "string" ? data.rev : null;
    loaded = summary.available;
    setFormVisible(summary.available);
    renderSummary(summary);
    if (!summary.available) {
      setDegrade(t(summary.errorKey ?? "piConfig.unavailable"));
      setStatus("");
      if (keepError) showErrorText(keepError);
      return;
    }
    const providerInput = $("pi-config-provider");
    if (summary.rows.length) {
      const pick = rowById(preferred)
        ? preferred
        : rowById(summary.defaults.provider)
          ? summary.defaults.provider
          : summary.rows[0].id;
      selectProvider(pick);
    } else {
      selectedProviderId = "";
      if (providerInput) providerInput.value = "custom.pi-gateway";
      clearFormSecrets();
      updateFormFields({ prefill: true });
      refreshActiveRow();
    }
    setStatus("");
  } catch (err) {
    loaded = false;
    currentSummary = null;
    latestRev = null;
    setFormVisible(false);
    clear($("pi-config-providers"));
    clear($("pi-config-defaults"));
    clear($("pi-config-warnings"));
    if (err?.status === 403) setDegrade(t("piConfig.needAuth"));
    else if (err?.status === 404) setDegrade(t("piConfig.needUpgrade"));
    else setDegrade(t("piConfig.loadFailed", { message: tError(err) }));
    setStatus("");
  }
  if (keepError) showErrorText(keepError);
}

/** 文本域/输入里的模型 id：换行或逗号分隔，去空白后映射成 `[{id}]`。 */
function parseModelIds(text) {
  return String(text ?? "")
    .split(/[\n,]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((id) => ({ id }));
}

async function savePiConfig() {
  if (!loaded || !currentSummary?.available) {
    const message = t("piConfig.notLoaded");
    showErrorText(message);
    setStatus(message);
    return;
  }
  clearErrors();
  const providerInput = $("pi-config-provider");
  const providerId = providerInput ? providerInput.value.trim() : "";
  const existing = rowById(providerId);
  if (existing && existing.writable !== true) {
    const message = t("piConfig.readOnlyHint");
    showErrorText(message);
    setStatus(message);
    return;
  }
  const parsedModels = parseModelIds($("pi-config-models")?.value ?? "");
  const models = parsedModels.length > 0 ? parsedModels : existing ? undefined : [];
  const built = buildGatewayRequest({
    rev: latestRev,
    provider: providerId,
    baseUrl: $("pi-config-baseurl")?.value ?? "",
    apiKey: $("pi-config-apikey")?.value ?? "",
    clearKey: $("pi-config-clearkey")?.checked === true,
    api: $("pi-config-api")?.value ?? "",
    models,
  });
  if (!built.ok) {
    showErrorKeys(built.errors);
    setStatus(t("piConfig.fixErrors"));
    return;
  }
  setStatus(t("piConfig.saving"));
  try {
    await api(endpointPath("pi-model-config-gateway-put"), { method: "PUT", body: built.request });
    clearFormSecrets();
    await loadPiConfigPanel({ selectProvider: built.request.provider });
    setStatus(t("piConfig.saved", { provider: built.request.provider }));
  } catch (err) {
    if (err?.code === "pi_config_corrupt") {
      await loadPiConfigPanel({ keepError: t("piConfig.corrupt"), selectProvider: providerId });
      setStatus("");
      return;
    }
    if (err?.status === 409 || err?.code === "pi_config_conflict") {
      await loadPiConfigPanel({ keepError: t("piConfig.conflict"), selectProvider: providerId });
      setStatus("");
      return;
    }
    const message = t("piConfig.saveFailed", { message: tError(err) });
    showErrorText(message);
    setStatus(message);
  }
}

export function openPiConfigPanel() {
  openModal("pi-config-panel");
  clearFormSecrets();
  loadPiConfigPanel().catch(() => {});
}

export function closePiConfigPanel() {
  closeModal("pi-config-panel");
  clearFormSecrets();
}

registerModalCloser("pi-config-panel", closePiConfigPanel);

export function bindPiConfigPanel() {
  $("btn-pi-config")?.addEventListener("click", () => openPiConfigPanel());
  $("btn-pi-config-refresh")?.addEventListener("click", () => {
    loadPiConfigPanel().catch(() => {});
  });
  $("btn-pi-config-close")?.addEventListener("click", closePiConfigPanel);
  $("pi-config-panel")?.addEventListener("click", (event) => {
    if (event.target === $("pi-config-panel")) closePiConfigPanel();
  });
  $("pi-config-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    savePiConfig().catch(() => {});
  });
  $("pi-config-provider")?.addEventListener("input", () => {
    selectedProviderId = $("pi-config-provider")?.value.trim() ?? "";
    updateFormFields();
    refreshActiveRow();
  });
}
