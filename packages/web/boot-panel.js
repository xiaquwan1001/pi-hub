// 开机名单 / 开机指令面板（boot-GUI hub 侧 R3，user-todo-20261222；R5 框架优先改版）。
// 入口：设置弹层「开机名单」（编辑 boot-list.txt / boot-aliases.tsv，保存后展示服务端校验）；
// 会话 ⋯ 菜单 / 工作区组头 ⋮ 菜单「开机指令」（编辑 <cwd>/.pi/boot/INBOX.md，展示 mtime/状态/只读 pointers）。
// R5 框架优先（PLAN multiplatform-adapt-r1）：
//   - 文件夹选择复用新建工作区的共享选择器（cwd-picker.js 的 `#cwd-picker-modal`），不再自绘目录浏览；
//   - 项目 = 原生 checkbox 列表（勾选顺序即名单顺序）；别名由目录 basename 自动派生并去重（CJK 名回落 `p<N>`），
//     界面不再要求用户起别名/填路径；旧 boot-aliases.tsv 行照常读取，仍写出插件兼容的两文件；
//   - `@at` 用浏览器原生 `<input type="datetime-local">`（留空 = 默认下一个本地 09:00）；
//   - 没有试算按钮：保存时服务端本来就会返回 validation，errors/warnings 带行号照旧展示；
//   - 原文件注释行 / 无法结构化的原行原样保留写回（不丢用户原注释）。
// 约束：所有文本写入走 textContent/value（不拼 innerHTML）；调端点一律 endpointPath(契约 id)；
// 校验结果只如实展示服务端返回的 validation（available:false 不伪造 ok，errors/warnings 带行号）。

import { $, state } from "./state.js";
import { api, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { normalizeWorkspacePath } from "./workspaces.js";
import { openCwdPickerFor } from "./cwd-picker.js";
import { t, tError, onLocaleChange } from "./i18n.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";

let inboxCwd = null;
let listLoaded = false;
let inboxLoaded = false;

/** 名单结构化模型：comments 原注释行、at = `@at` 时间、preserved 原样写回行、groups 名单行（每行一组单元键）。 */
let listModel = { at: "", comments: [], preserved: [], groups: [] };
/** 别名表结构化模型：rows = { id, alias, path }（id 稳定，勾选键用它；alias 由目录名自动派生）。 */
let aliasModel = { comments: [], preserved: [], rows: [] };
let rowSeq = 0;

const AT_PREFIX = "@at";
const TIME_TOKEN_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
/** pi-taskboard `parseAliases` 对别名的硬约束（`boot-list.mjs`）：首字符字母数字，其余字母数字与 `._-`。 */
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ALIAS_KEY_PREFIX = "alias:";
const RAW_KEY_PREFIX = "raw:";

function clearBox(el) {
  if (el) el.textContent = "";
}

function mk(tag, className = "", text = "") {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function line(container, text, className = "") {
  if (!container) return null;
  const div = mk("div", className, text);
  container.append(div);
  return div;
}

function baseName(file) {
  if (typeof file !== "string" || !file) return "";
  const parts = file.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || file;
}

// ---------- 结构化模型：解析 / 生成（纯函数，测试可直接断言） ----------

/**
 * 解析 boot-list.txt：`#` 注释保留；`@at <时间>` 唯一且形状为 `YYYY-MM-DDTHH:MM` 则落 at（重复/坏形状进 preserved）；
 * 行首时间的行与无法结构化的行原样进 preserved；其余行按空白拆成单元键（别名行 → `alias:<id>`，否则 `raw:<name>`）。
 */
export function parseListContent(text, aliasRows = []) {
  const byAlias = new Map();
  for (const row of Array.isArray(aliasRows) ? aliasRows : []) {
    const name = String(row?.alias ?? "").trim();
    if (name && !byAlias.has(name)) byAlias.set(name, row.id);
  }
  const keyFor = (name) => (byAlias.has(name) ? `${ALIAS_KEY_PREFIX}${byAlias.get(name)}` : `${RAW_KEY_PREFIX}${name}`);
  const model = { at: "", comments: [], preserved: [], groups: [] };
  for (const rawLine of String(text ?? "").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) { model.comments.push(trimmed); continue; }
    const tokens = trimmed.split(/\s+/);
    if (tokens[0] === AT_PREFIX) {
      if (tokens.length === 2 && TIME_TOKEN_RE.test(tokens[1]) && !model.at) { model.at = tokens[1]; continue; }
      model.preserved.push(trimmed);
      continue;
    }
    if (TIME_TOKEN_RE.test(tokens[0])) { model.preserved.push(trimmed); continue; }
    model.groups.push(tokens.map(keyFor));
  }
  return model;
}

/** 结构化模型 → boot-list.txt 文本（注释 → @at → 保留行 → 名单行，一组一行、空白分隔）。 */
export function serializeListContent(model, aliasRows = []) {
  const rowsById = new Map((Array.isArray(aliasRows) ? aliasRows : []).map((row) => [row.id, row]));
  const nameFor = (key) => {
    const text = String(key ?? "");
    if (text.startsWith(ALIAS_KEY_PREFIX)) return String(rowsById.get(Number(text.slice(ALIAS_KEY_PREFIX.length)))?.alias ?? "").trim();
    return text.startsWith(RAW_KEY_PREFIX) ? text.slice(RAW_KEY_PREFIX.length) : text;
  };
  const lines = [...(model.comments ?? [])];
  if (model.at) lines.push(`${AT_PREFIX} ${model.at}`);
  for (const preserved of model.preserved ?? []) lines.push(preserved);
  for (const group of model.groups ?? []) {
    const names = group.map(nameFor).filter(Boolean);
    if (names.length) lines.push(names.join(" "));
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}

/** 解析 boot-aliases.tsv：注释保留；两段行 → alias 行；其余原样进 preserved（校验器仍按原行报行号）。 */
export function parseAliasContent(text) {
  const model = { comments: [], preserved: [], rows: [] };
  for (const rawLine of String(text ?? "").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) { model.comments.push(trimmed); continue; }
    const parts = trimmed.split(/\s+/);
    if (parts.length === 2) { rowSeq += 1; model.rows.push({ id: rowSeq, alias: parts[0], path: parts[1] }); continue; }
    model.preserved.push(trimmed);
  }
  return model;
}

/** 别名表模型 → boot-aliases.tsv 文本（每行 `<别名>\t<绝对路径>`；半行按原文写回，让校验器如实报错）。 */
export function serializeAliasContent(model) {
  const lines = [...(model.comments ?? [])];
  for (const row of model.rows ?? []) {
    const alias = String(row.alias ?? "").trim();
    const path = String(row.path ?? "").trim();
    if (!alias && !path) continue;
    lines.push(alias && path ? `${alias}\t${path}` : alias || path);
  }
  for (const preserved of model.preserved ?? []) lines.push(preserved);
  return lines.length ? `${lines.join("\n")}\n` : "";
}

/**
 * 目录路径 → 内部别名（pi-taskboard 兼容）：basename 只留 `[A-Za-z0-9._-]`，首字符非字母数字前置 `p`；
 * 净化后为空（如纯 CJK 目录名）回落 `p<序号>`；与 `taken` 重名追加 `-2`、`-3`…
 */
export function deriveAliasForPath(path, taken = new Set()) {
  const clean = baseName(String(path ?? "")).replace(/[^A-Za-z0-9._-]/g, "");
  if (!clean) {
    for (let n = 1; ; n += 1) {
      const fallback = `p${n}`;
      if (!taken.has(fallback)) return fallback;
    }
  }
  const base = ALIAS_RE.test(clean) ? clean : `p${clean}`;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// ---------- 勾选单元（别名表的目录项目 + 原名单里的未登记 token） ----------

function selectedKeys() {
  return listModel.groups.flat();
}

function isUnitSelected(key) {
  return listModel.groups.some((group) => group.includes(key));
}

function takenAliases(exceptId = null) {
  const taken = new Set();
  for (const row of aliasModel.rows) {
    if (row.id === exceptId) continue;
    const alias = String(row.alias ?? "").trim();
    if (alias) taken.add(alias);
  }
  return taken;
}

/** 项目显示名 = 目录 basename（派生别名只是内部 token，不做输入框）。 */
function projectName(row) {
  const path = String(row?.path ?? "").trim();
  return baseName(path) || String(row?.alias ?? "").trim() || path;
}

/** 可勾选单元：目录项目（别名行）+ 原名单里未登记的 raw 键；勾选中的排在前面（可见顺序 = 名单顺序）。 */
function orderedUnits() {
  const units = [];
  const byKey = new Map();
  for (const row of aliasModel.rows) {
    const key = `${ALIAS_KEY_PREFIX}${row.id}`;
    const entry = { key, label: projectName(row), path: String(row.path ?? "").trim(), unknown: false, checked: false, rowId: row.id };
    units.push(entry);
    byKey.set(key, entry);
  }
  for (const key of selectedKeys()) {
    if (byKey.has(key)) continue;
    const label = key.startsWith(RAW_KEY_PREFIX) ? key.slice(RAW_KEY_PREFIX.length) : key;
    const entry = { key, label, path: "", unknown: true, checked: false, rowId: null };
    units.push(entry);
    byKey.set(key, entry);
  }
  const ordered = [];
  for (const key of selectedKeys()) {
    const entry = byKey.get(key);
    if (!entry) continue;
    entry.checked = true;
    ordered.push(entry);
    byKey.delete(key);
  }
  for (const entry of units) if (byKey.has(entry.key)) ordered.push(entry);
  return ordered;
}

function toggleUnit(key) {
  if (typeof key !== "string" || !key) return;
  if (isUnitSelected(key)) {
    listModel.groups = listModel.groups.map((group) => group.filter((item) => item !== key)).filter((group) => group.length > 0);
    return;
  }
  listModel.groups = [...listModel.groups, [key]];
}

// ---------- 渲染：项目勾选列表 / 保留行 ----------

function renderUnits() {
  const box = $("boot-list-units");
  if (!box) return;
  clearBox(box);
  const units = orderedUnits();
  if (!units.length) return line(box, t("bootList.unitsEmpty"), "hint small");
  for (const unit of units) {
    const item = mk("div", "boot-project-item");
    const row = mk("label", "boot-project-row");
    const check = mk("input", "boot-project-check");
    check.type = "checkbox";
    check.checked = unit.checked === true;
    check.dataset.bootAct = "toggle-unit";
    check.dataset.unit = unit.key;
    check.setAttribute("aria-label", unit.label || t("bootList.unitUnknown"));
    const text = mk("span", "boot-project-text");
    text.append(mk("span", "boot-project-name", unit.label));
    if (unit.path) {
      const pathEl = mk("span", "boot-project-path", unit.path);
      pathEl.title = unit.path;
      text.append(pathEl);
    } else if (unit.unknown) text.append(mk("span", "boot-unit-unknown", t("bootList.unitUnknown")));
    row.append(check, text);
    item.append(row);
    if (unit.rowId !== null) {
      const remove = mk("button", "btn boot-project-remove", t("bootList.projectRemove"));
      remove.type = "button";
      remove.dataset.bootAct = "project-remove";
      remove.dataset.row = String(unit.rowId);
      remove.setAttribute("aria-label", t("bootList.projectRemoveAria", { name: unit.label }));
      item.append(remove);
    }
    box.append(item);
  }
}

function renderActionButton(containerId, act, textKey) {
  const box = $(containerId);
  if (!box) return;
  clearBox(box);
  const btn = mk("button", "btn", t(textKey));
  btn.type = "button";
  btn.dataset.bootAct = act;
  box.append(btn);
}

function renderPreservedLines(containerId, labelKey, rows) {
  const box = $(containerId);
  if (!box) return;
  clearBox(box);
  box.hidden = rows.length === 0;
  if (!rows.length) return;
  line(box, t(labelKey), "hint small");
  for (const text of rows) box.append(mk("div", "boot-preserved-line", text));
}

/** 整块按模型重画（加载/保存/语言切换都走这里；动态标签用 t() 直写）。 */
function renderBootStructure() {
  const atInput = $("boot-list-at");
  if (atInput) atInput.value = String(listModel.at ?? "");
  renderUnits();
  renderActionButton("boot-list-actions", "add-from-folder", "bootList.addFromFolder");
  renderPreservedLines("boot-list-preserved", "bootList.preservedLabel", listModel.preserved ?? []);
  renderPreservedLines("boot-aliases-preserved", "bootList.aliasNotesLabel", aliasModel.preserved ?? []);
}

// ---------- 项目增删（目录来自共享文件夹选择器；别名自动派生） ----------

/** 选中的目录 → 项目：新路径新增行并自动勾选；已存在路径不重复建行，只补勾选。 */
function addProjectFromPath(rawPath) {
  const path = normalizeWorkspacePath(String(rawPath ?? "").trim());
  if (!path) return;
  const existing = aliasModel.rows.find((row) => normalizeWorkspacePath(String(row.path ?? "")) === path);
  if (existing) {
    const key = `${ALIAS_KEY_PREFIX}${existing.id}`;
    if (!isUnitSelected(key)) toggleUnit(key);
    renderUnits();
    return;
  }
  rowSeq += 1;
  const row = { id: rowSeq, alias: deriveAliasForPath(path, takenAliases()), path };
  aliasModel.rows.push(row);
  toggleUnit(`${ALIAS_KEY_PREFIX}${row.id}`);
  renderUnits();
}

function openProjectPicker(opener = null) {
  openCwdPickerFor({ initialPath: "", onPick: (picked) => addProjectFromPath(picked), opener }).catch(() => {});
}

function removeProjectRow(rowId) {
  const index = aliasModel.rows.findIndex((item) => item.id === rowId);
  if (index < 0) return;
  aliasModel.rows.splice(index, 1);
  const key = `${ALIAS_KEY_PREFIX}${rowId}`;
  listModel.groups = listModel.groups.map((group) => group.filter((item) => item !== key)).filter((group) => group.length > 0);
  renderUnits();
}

// ---------- 面板事件（单一委托：动态按钮不进 index.html 静态入口计数） ----------

const bootClickActs = {
  "toggle-unit": (target) => {
    toggleUnit(target.dataset.unit ?? "");
    renderUnits();
  },
  "add-from-folder": (target) => openProjectPicker(target ?? null),
  "project-remove": (target) => removeProjectRow(Number(target.dataset.row)),
};

function onBootListClick(event) {
  const target = event?.target;
  const handler = bootClickActs[target?.dataset?.bootAct ?? ""];
  if (handler) return handler(target);
  if (target === $("boot-list")) closeBootList();
}

function onBootListInput(event) {
  const target = event?.target;
  if ((target?.dataset?.bootAct ?? "") !== "at") return;
  listModel.at = String(target.value ?? "").trim();
}

/** 提交前把原生时间控件的当前值同步回模型（模型里唯一的纯文字来源）。 */
function syncModelsFromDom() {
  const atInput = $("boot-list-at");
  if (atInput) listModel.at = String(atInput.value ?? "").trim();
}

// ---------- 校验结果渲染（原口径不变） ----------

/** 校验结果 → 展示行（不可用/ok/errors/warnings/sessions；行号与文件名原样来自 plugin 返回）。 */
function bootValidationLines(validation) {
  if (!validation || validation.available !== true) {
    const reason = validation?.error?.message ?? "unknown";
    return { available: false, head: t("bootList.validateUnavailable", { message: reason }), items: [], sessions: null };
  }
  const items = [];
  const renderIssue = (issue, className) => {
    const whereParts = [];
    const file = baseName(issue?.file);
    if (file) whereParts.push(file);
    if (Number.isInteger(issue?.line)) whereParts.push(t("bootList.lineN", { line: issue.line }));
    items.push({
      className,
      text: t("bootList.issueLine", { where: whereParts.join(" ") || "-", message: issue?.message ?? "" }),
    });
  };
  for (const issue of validation.errors ?? []) renderIssue(issue, "boot-issue boot-issue-error");
  for (const issue of validation.warnings ?? []) renderIssue(issue, "boot-issue boot-issue-warning");
  const sessions = Array.isArray(validation.sessions) ? validation.sessions.length : 0;
  return { available: true, ok: validation.ok === true, items, sessions };
}

function renderBootValidation(validation, { viaSave = false } = {}) {
  const box = $("boot-validation");
  if (!box) return;
  clearBox(box);
  const view = bootValidationLines(validation);
  if (!view.available) {
    line(box, view.head, "hint small boot-degrade");
    return;
  }
  const headKey = view.ok
    ? viaSave
      ? "bootList.validateViaSaveOk"
      : "bootList.checkOk"
    : viaSave
      ? "bootList.validateViaSaveFailed"
      : "bootList.checkFailed";
  line(box, t(headKey), view.ok ? "boot-ok" : "boot-err");
  if (!view.items.length) line(box, t("bootList.noIssues"), "hint small");
  for (const item of view.items) line(box, item.text, item.className);
  line(box, t("bootList.sessionsCount", { count: view.sessions ?? 0 }), "hint small");
}

function readErrorNotes(entry, emptyKey) {
  const notes = [];
  if (!entry || entry.exists !== true) notes.push(t(emptyKey));
  if (entry?.tooLarge) notes.push(t("bootList.tooLarge", { bytes: entry.bytes ?? "?" }));
  if (entry?.readError) notes.push(t("bootList.readError", { message: entry.readError }));
  return notes;
}

function renderBootList(data, { viaSave = false } = {}) {
  const files = data?.files ?? {};
  const list = files.list ?? {};
  const aliases = files.aliases ?? {};
  const sessions = files.sessions ?? {};
  aliasModel = parseAliasContent(typeof aliases.content === "string" ? aliases.content : "");
  listModel = parseListContent(typeof list.content === "string" ? list.content : "", aliasModel.rows);
  renderBootStructure();
  const notes = [...readErrorNotes(list, "bootList.emptyFileHint"), ...readErrorNotes(aliases, "bootList.notPresent")];
  $("boot-list-status").textContent = notes.join(" · ");
  const body = $("boot-sessions-body");
  clearBox(body);
  line(body, t("bootList.sessionsReadOnly"), "hint small");
  if (sessions.tooLarge) line(body, t("bootList.tooLarge", { bytes: sessions.bytes ?? "?" }), "hint small");
  else if (typeof sessions.content === "string") body.append(mk("pre", "boot-pointers", sessions.content));
  else if (sessions.readError) line(body, t("bootList.readError", { message: sessions.readError }), "hint small");
  else line(body, t("bootList.notPresent"), "hint small");
  renderBootValidation(data?.validation ?? null, { viaSave });
}

async function loadBootList() {
  const status = $("boot-list-status");
  listLoaded = false;
  if (status) status.textContent = t("bootList.loading");
  try {
    const data = await api(endpointPath("ops-boot-list-get"));
    listLoaded = true;
    renderBootList(data);
  } catch (err) {
    if (status) status.textContent = t("bootList.readError", { message: tError(err) });
    const box = $("boot-validation");
    clearBox(box);
    line(box, t("bootList.readError", { message: tError(err) }), "hint small boot-degrade");
  }
}

async function submitBootList() {
  const status = $("boot-list-status");
  if (!listLoaded) {
    const message = t("bootList.notLoaded");
    if (status) status.textContent = message;
    toast(message);
    return;
  }
  syncModelsFromDom();
  const payload = {
    aliasesContent: serializeAliasContent(aliasModel),
    listContent: serializeListContent(listModel, aliasModel.rows),
  };
  try {
    const data = await api(endpointPath("ops-boot-list-put"), { method: "PUT", body: payload });
    renderBootList(data, { viaSave: true });
    const backup = Array.isArray(data?.backups) ? data.backups[0] : null;
    const message = backup ? t("bootList.saved", { backup }) : t("bootList.savedNoBackup");
    if (status) status.textContent = message;
    toast(message);
  } catch (err) {
    const message = t("bootList.saveFailed", { message: tError(err) });
    if (status) status.textContent = message;
    toast(message);
  }
}

export function openBootList() {
  openModal("boot-list");
  loadBootList().catch(() => {});
}

export function closeBootList() {
  closeModal("boot-list");
}

registerModalCloser("boot-list", closeBootList);

// ---------- 开机指令（INBOX.md） ----------

function currentSessionCwd() {
  return state.session?.cwd ?? state.sessions.find((row) => row.id === state.sessionId)?.cwd ?? null;
}

function inboxStateText(inbox) {
  const reason = inbox?.reason ?? "-";
  const state = inbox?.state;
  // 不用 switch 分派状态：check-protocol 会把 web 源码里的 case 标签当作 SSE 事件消费抽取。
  if (state === "pending") return t("bootInbox.statePending");
  if (state === "stale") return t("bootInbox.stateStale");
  if (state === "consumed") return t("bootInbox.stateConsumed");
  if (state === "none") return t("bootInbox.stateNone");
  return t("bootInbox.stateUnknown", { reason });
}

function consumptionText(consumption) {
  if (!consumption) return t("bootInbox.consumedNone");
  if (consumption.mapped === false) {
    return t("bootInbox.consumedUnmapped", { reason: consumption.reason ?? "-" });
  }
  if (!consumption.archiveCount) return t("bootInbox.consumedNone");
  const latest = consumption.latestConsumedAt ?? consumption.latestArchive ?? "-";
  return t("bootInbox.consumedCount", { count: consumption.archiveCount, latest });
}

function renderBootInbox(data) {
  $("boot-inbox-path").textContent = data?.cwd ?? inboxCwd ?? "";
  const inbox = data?.inbox ?? {};
  $("boot-inbox-text").value = typeof inbox.content === "string" ? inbox.content : "";
  const statusParts = [`${t("bootInbox.stateLabel")}: ${inboxStateText(inbox)}`];
  if (inbox.exists) {
    const age =
      typeof inbox.ageMs === "number"
        ? t("time.hoursAgo", { n: Math.max(0, Math.round(inbox.ageMs / 3_600_000)) })
        : "-";
    statusParts.push(t("bootInbox.statLine", { mtime: inbox.mtime ?? "-", age }));
    statusParts.push(inbox.willInject ? t("bootInbox.willInject") : t("bootInbox.noInject"));
  }
  if (inbox.tooLarge) statusParts.push(t("bootInbox.tooLarge"));
  if (inbox.readError) statusParts.push(t("bootInbox.loadFailed", { message: inbox.readError }));
  $("boot-inbox-status").textContent = statusParts.join(" · ");

  const consumptionBody = $("boot-inbox-consumption-body");
  clearBox(consumptionBody);
  line(consumptionBody, consumptionText(data?.consumption), "hint small");
  line(consumptionBody, t("bootInbox.consumedHonest"), "hint small");

  const pointers = data?.pointers ?? {};
  const pre = $("boot-inbox-pointers");
  if (pointers.tooLarge) pre.textContent = t("bootInbox.tooLarge");
  else if (typeof pointers.content === "string") pre.textContent = pointers.content;
  else if (pointers.readError) pre.textContent = t("bootInbox.loadFailed", { message: pointers.readError });
  else pre.textContent = t("bootInbox.pointersNone");
}

async function loadBootInbox() {
  if (!inboxCwd) return;
  inboxLoaded = false;
  $("boot-inbox-status").textContent = t("bootInbox.loading");
  try {
    const path = `${endpointPath("workspaces-boot-inbox-get")}?cwd=${encodeURIComponent(inboxCwd)}`;
    const data = await api(path);
    inboxLoaded = true;
    renderBootInbox(data);
  } catch (err) {
    $("boot-inbox-status").textContent = t("bootInbox.loadFailed", { message: tError(err) });
  }
}

async function submitBootInbox() {
  if (!inboxCwd) return;
  if (!inboxLoaded) {
    const message = t("bootInbox.notLoaded");
    $("boot-inbox-status").textContent = message;
    toast(message);
    return;
  }
  const content = $("boot-inbox-text").value;
  const path = `${endpointPath("workspaces-boot-inbox-put")}?cwd=${encodeURIComponent(inboxCwd)}`;
  try {
    const data = await api(path, { method: "PUT", body: { content } });
    renderBootInbox(data);
    const message = t("bootInbox.saved", {
      mtime: data?.inbox?.mtime ?? "-",
      state: inboxStateText(data?.inbox ?? {}),
    });
    $("boot-inbox-status").textContent = message;
    toast(message);
  } catch (err) {
    const message = t("bootInbox.saveFailed", { message: tError(err) });
    $("boot-inbox-status").textContent = message;
    toast(message);
  }
}

export function openBootInbox(cwd = null) {
  const target = typeof cwd === "string" && cwd.trim() ? cwd : currentSessionCwd();
  if (!target) {
    toast(t("bootInbox.workspaceMissing"));
    return;
  }
  inboxCwd = target;
  inboxLoaded = false;
  openModal("boot-inbox");
  $("boot-inbox-path").textContent = target;
  $("boot-inbox-status").textContent = t("bootInbox.loading");
  $("boot-inbox-text").value = "";
  loadBootInbox().catch(() => {});
}

export function closeBootInbox() {
  closeModal("boot-inbox");
}

registerModalCloser("boot-inbox", closeBootInbox);

/** panels.js#bindPanels 调用的接线入口（按钮 id 与 index.html 一一对应；菜单项接线在 dialogs.js）。 */
export function bindBootPanel() {
  $("btn-boot-list")?.addEventListener("click", () => openBootList());
  $("btn-boot-list-reload")?.addEventListener("click", () => {
    loadBootList().catch(() => {});
  });
  $("btn-boot-list-close")?.addEventListener("click", closeBootList);
  $("boot-list")?.addEventListener("click", onBootListClick);
  $("boot-list")?.addEventListener("input", onBootListInput);
  onLocaleChange(() => {
    const root = $("boot-list");
    if (!root || root.hidden) return;
    renderBootStructure();
  });
  $("boot-list-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    submitBootList().catch(() => {});
  });
  $("btn-boot-inbox-reload")?.addEventListener("click", () => {
    loadBootInbox().catch(() => {});
  });
  $("btn-boot-inbox-close")?.addEventListener("click", closeBootInbox);
  $("boot-inbox")?.addEventListener("click", (event) => {
    if (event.target === $("boot-inbox")) closeBootInbox();
  });
  $("boot-inbox-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    submitBootInbox().catch(() => {});
  });
}
