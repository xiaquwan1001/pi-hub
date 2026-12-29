// Hub 级覆盖与输入栏草稿分开保存：空选项明确表示删除该覆盖，而非写入当前 pi 值。
import { $, state } from "./state.js";
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t, tError } from "./i18n.js";
import { thinkingLevelLabel } from "./model-format.js";
import { markOpsOperatorDenied, opsIsOperatorKnown } from "./ops-panel.js";
import { applyPickerDefaults, loadModels, renderSessionModelMeta } from "./session-model-meta.js";

let view = null;
let loading = false;
let saving = false;
let saved = false;
let failure = null;

function choices(select, rows, value) {
  select.textContent = "";
  select.append(new Option(t("settings.followPi"), ""));
  for (const [id, label] of rows) select.append(new Option(label, id));
  // 模型被移除或换模型后旧档位不再可用，仍允许用户清除覆盖。
  if (value && !rows.some(([id]) => id === value)) {
    select.append(new Option(t("composer.notInList", { label: value }), value));
  }
  select.value = value ?? "";
}

export function renderSessionDefaults() {
  const section = $("settings-session-defaults");
  if (!section) return;
  section.hidden = Boolean(view && !Object.prototype.hasOwnProperty.call(view, "defaultThinkingLevel"));
  if (section.hidden) return;
  const model = $("settings-default-model");
  const level = $("settings-default-level");
  const denied = opsIsOperatorKnown() === false;
  model.disabled = level.disabled = !view || loading || saving || denied;
  if (!saving) {
    choices(model, state.models.map(({ provider, id, name }) => {
      const ref = `${provider}/${id}`;
      return [ref, name && name !== id ? `${name} · ${ref}` : ref];
    }), view?.defaultModel);
    choices(level, (view?.levels ?? []).map((id) => [id, thinkingLevelLabel(id)]), view?.defaultThinkingLevel);
  }
  $("settings-default-effective").textContent = view?.model ? t("settings.defaultsEffective", {
    model: view.model, level: thinkingLevelLabel(view.level),
  }) : view?.defaultModel ? t("settings.defaultsUnconfirmed") : "";
  const status = $("settings-default-status");
  if (loading) status.textContent = t("common.loading");
  else if (!view) status.textContent = t("settings.defaultsFailed");
  else if (denied) status.textContent = t("settings.operatorRequiredHint");
  else if (saving) status.textContent = t("settings.defaultsSaving");
  else if (failure) status.textContent = t("settings.maxLiveSaveFailed", { message: tError(failure) });
  else status.textContent = saved ? t("settings.defaultsSaved") : "";
  status.hidden = !status.textContent;
}

export async function loadSessionDefaults() {
  if (saving) return;
  const revision = ++state.defaultsRevision;
  loading = true;
  saved = false;
  failure = null;
  renderSessionDefaults();
  const data = await loadModels();
  if (revision !== state.defaultsRevision) return;
  view = data;
  loading = false;
  renderSessionDefaults();
}

async function save(patch) {
  if (!view || loading || saving || opsIsOperatorKnown() === false) return;
  saving = true;
  saved = false;
  failure = null;
  renderSessionDefaults();
  try {
    view = await api(endpointPath("thinking-defaults-set"), { method: "POST", body: patch });
    state.defaultsRevision++;
    applyPickerDefaults(view);
    renderSessionModelMeta();
    saved = true;
  } catch (err) {
    if (err?.code === "operator_required") markOpsOperatorDenied();
    failure = err;
  } finally {
    saving = false;
    renderSessionDefaults();
  }
}

export function bindSessionDefaults() {
  $("settings-default-model").addEventListener("change", (event) => save({ defaultModel: event.target.value || null }));
  $("settings-default-level").addEventListener("change", (event) => save({ defaultThinkingLevel: event.target.value || null }));
}
