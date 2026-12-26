// 抽屉「已迁移 / 占位工作区」折叠段（纯 DOM，不碰会话生命周期）：
// 服务端 `exists===false` 与本地无会话占位路径由 workspaces.js#collectMigratedWorkspaces 收集，
// 这里只展示 + 提供清理按钮；清理回调由 drawer.link 注入（session-prefs.js#cleanupPlaceholderReferences）。
import { t } from "./i18n.js";

/** 折叠段本屏展开态：默认收起（与 inactive 段同口径，不写长期 prefs）。 */
let migratedSectionExpanded = false;

/**
 * 往 `#session-list` 末尾追加已迁移/占位折叠段。搜索态由调用方不调用（不混入正常搜索结果）。
 * @param {HTMLElement} host `#session-list`
 * @param {Array<{path:string,name:string,kind:string,sessions?:number,active?:boolean}>} entries
 * @param {(paths:string[])=>{dropped:string[],keptActive:string[]}|void} [onClean]
 */
export function renderMigratedSection(host, entries = [], onClean) {
  const list = Array.isArray(entries) ? entries.filter((item) => item && item.path) : [];
  if (!host || !list.length) return;
  const expanded = migratedSectionExpanded;
  const headWrap = document.createElement("div");
  headWrap.className = "migrated-section-head";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "inactive-toggle migrated-toggle";
  toggle.dataset.role = "migrated-toggle";
  toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  toggle.textContent = t("workspaces.migratedSectionTitle", { n: list.length });
  const body = document.createElement("div");
  body.className = "inactive-groups migrated-groups";
  body.hidden = !expanded;
  toggle.addEventListener("click", () => {
    migratedSectionExpanded = !migratedSectionExpanded;
    toggle.setAttribute("aria-expanded", migratedSectionExpanded ? "true" : "false");
    body.hidden = !migratedSectionExpanded;
  });
  const cleanAll = document.createElement("button");
  cleanAll.type = "button";
  cleanAll.className = "migrated-clean-all";
  cleanAll.dataset.role = "migrated-clean-all";
  cleanAll.textContent = t("workspaces.cleanAllPlaceholders");
  cleanAll.disabled = typeof onClean !== "function";
  cleanAll.addEventListener("click", (event) => {
    event.stopPropagation();
    if (typeof onClean === "function") onClean(list.map((item) => item.path));
  });
  headWrap.append(toggle, cleanAll);
  host.append(headWrap, body);
  for (const entry of list) {
    const item = document.createElement("div");
    item.className = "migrated-item" + (entry.active ? " active" : "");
    item.dataset.path = entry.path;
    const info = document.createElement("div");
    info.className = "migrated-info";
    const name = document.createElement("div");
    name.className = "migrated-name";
    name.textContent = entry.name || entry.path;
    name.title = entry.path;
    const path = document.createElement("div");
    path.className = "migrated-path";
    path.textContent = entry.path;
    const line = document.createElement("div");
    line.className = "migrated-line";
    const badge = document.createElement("span");
    badge.className = "badge migrated";
    badge.textContent = entry.kind === "migrated" ? t("workspaces.migratedBadge") : t("workspaces.placeholderBadge");
    line.append(badge);
    if (entry.active) {
      const activeBadge = document.createElement("span");
      activeBadge.className = "badge active";
      activeBadge.textContent = t("workspaces.activeBadge");
      line.append(document.createTextNode(" "), activeBadge);
    }
    const count = document.createElement("span");
    count.className = "migrated-count";
    count.textContent = t("workspaces.migratedSessions", { n: Number(entry.sessions) || 0 });
    line.append(document.createTextNode(" "), count);
    info.append(name, path, line);
    const clean = document.createElement("button");
    clean.type = "button";
    clean.className = "migrated-clean";
    clean.dataset.path = entry.path;
    clean.textContent = t("workspaces.cleanPlaceholder");
    clean.title = t("workspaces.cleanPlaceholder");
    clean.setAttribute("aria-label", t("workspaces.cleanPlaceholder"));
    clean.disabled = typeof onClean !== "function";
    clean.addEventListener("click", (event) => {
      event.stopPropagation();
      if (typeof onClean === "function") onClean([entry.path]);
    });
    item.append(info, clean);
    body.append(item);
  }
}
