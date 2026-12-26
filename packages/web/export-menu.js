// 会话导出格式菜单（HTML / Markdown / 纯文本）：锚在 ⋮ 的「导出 / 分享」入口，格式选择后回调。
import { closeAnchoredPopup, openAnchoredPopup } from "./anchored-popup.js";
import { t } from "./i18n.js";

const EXPORT_FORMATS = [["html", "menu.exportHtml"], ["md", "menu.exportMd"], ["txt", "menu.exportTxt"]];
const EXPORT_MIME = { html: "text/html", md: "text/markdown", txt: "text/plain" };
const EXPORT_FALLBACK_NAME = { html: "session.html", md: "session.md", txt: "session.txt" };

export function exportMime(format) {
  return EXPORT_MIME[format] || "application/octet-stream";
}

export function exportFallbackName(format) {
  return EXPORT_FALLBACK_NAME[format] || "session.bin";
}

let exportFormatMenu = null;

/** 打开格式选择菜单；选中的 format 交给 onPick(format)。 */
export function openExportFormatMenu(anchor, onPick) {
  if (!exportFormatMenu) {
    exportFormatMenu = document.createElement("div");
    exportFormatMenu.id = "export-format-menu";
    exportFormatMenu.className = "ctx-menu export-format-menu";
    exportFormatMenu.setAttribute("role", "menu");
    document.body.append(exportFormatMenu);
  }
  const menu = exportFormatMenu;
  menu.textContent = "";
  for (const [format, labelKey] of EXPORT_FORMATS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.exportFormat = format;
    btn.setAttribute("role", "menuitem");
    btn.textContent = t(labelKey);
    btn.addEventListener("click", () => {
      closeAnchoredPopup(menu);
      if (typeof onPick === "function") onPick(format);
    });
    menu.append(btn);
  }
  openAnchoredPopup(menu, anchor, { place: "below" });
}
