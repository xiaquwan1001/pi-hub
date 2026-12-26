// 摘录图片分享卡片（B-37，对齐 DeepSeek 分享页）：在会话内选中文本 → 浮条「复制/全选/分享」→
// 分享打开深色引用卡片预览（Canvas 绘制为可按同一排版生成 PNG），「保存图片 / 分享」落盘或系统分享。
// 纯模型/排版在 model-share-card.js（DOM-free）；本文件只做 DOM/Canvas/事件接线。

import { $, state } from "./state.js";
import { showError, toast } from "./net.js";
import { t } from "./i18n.js";
import { copyText } from "./clipboard.js";
import { canShareFiles, hasShellShareFile, shareFailureKey, shareFile } from "./platform-share.js";
import { shareCardLayout, shareCardModel } from "./model-share-card.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js";

let shareCardBlob = null;
let selectionOwner = null;
let bound = false;

function parseHex(hex, fallback) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex ?? ""));
  if (!m) return fallback;
  const n = Number.parseInt(m[1], 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

/** 本地日期 yyyy-MM-dd（与安卓 shareCardDateText / fixture 同形）。 */
export function shareCardDate(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** 按版面宽度换行（CJK 按字、ASCII 按词；保留用户换行）。返回行数组。 */
export function wrapShareCardLines(ctx, text, maxWidth) {
  const out = [];
  const paragraphs = String(text ?? "").split("\n");
  for (const paragraph of paragraphs) {
    if (!paragraph) {
      out.push("");
      continue;
    }
    const tokens = paragraph.match(/[A-Za-z0-9_./:+-]+|\s+|[\s\S]/gu) ?? [];
    let line = "";
    const pushLine = () => {
      out.push(line.replace(/\s+$/, ""));
      line = "";
    };
    for (const token of tokens) {
      if (/^\s+$/.test(token)) {
        if (line && !line.endsWith(" ")) line += " ";
        continue;
      }
      if (ctx.measureText(line + token).width <= maxWidth) {
        line += token;
        continue;
      }
      if (line) pushLine();
      if (ctx.measureText(token).width <= maxWidth) {
        line = token;
        continue;
      }
      for (const ch of [...token]) {
        if (ctx.measureText(line + ch).width > maxWidth && line) pushLine();
        line += ch;
      }
    }
    pushLine();
  }
  return out.length ? out : [""];
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/**
 * 把分享卡片画到 canvas（逻辑尺寸 → scale 倍真实像素）。
 * 返回 { width, height }（逻辑尺寸）。
 */
export function drawShareCardCanvas(canvas, model) {
  const layout = shareCardLayout();
  const scale = layout.scale || 3;
  const ctx = canvas.getContext("2d");
  if (!ctx) return { width: layout.width, height: 0 };
  const bodyFont = `${layout.bodyFontSize}px sans-serif`;
  ctx.font = bodyFont;
  const contentW = layout.width - layout.padding * 2;
  const lines = wrapShareCardLines(ctx, model.text, contentW);
  const bodyH = Math.max(1, lines.length) * layout.bodyLineHeight;
  const dateH = layout.dateFontSize * 1.35;
  const disclaimerH = layout.disclaimerFontSize * 1.35;
  const cardH =
    layout.padding +
    layout.logoHeight +
    layout.sectionGap +
    bodyH +
    layout.dividerGap +
    1 +
    layout.dividerGap +
    dateH +
    disclaimerH +
    layout.padding;
  const totalW = layout.width + layout.outerPadding * 2;
  const totalH = cardH + layout.outerPadding * 2;
  canvas.width = Math.round(totalW * scale);
  canvas.height = Math.round(totalH * scale);
  canvas.style.aspectRatio = `${totalW} / ${totalH}`;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, totalW, totalH);

  const bg = parseHex(layout.background, "#101116");
  const cardBg = parseHex(layout.cardBackground, "#1c1d23");
  const fg = parseHex(layout.fg, "#f2f3f6");
  const fgDim = parseHex(layout.fgDim, "#9a9ba3");
  const accent = parseHex(layout.accent, "#4d6cff");
  const left = layout.outerPadding + layout.padding;
  const top = layout.outerPadding + layout.padding;

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, totalW, totalH);
  ctx.fillStyle = cardBg;
  roundRectPath(ctx, layout.outerPadding, layout.outerPadding, layout.width, cardH, layout.radius);
  ctx.fill();

  // 背景大引号（右上，低透明度）
  ctx.save();
  ctx.globalAlpha = 0.12;
  ctx.fillStyle = fg;
  ctx.font = `bold ${layout.quoteSize}px sans-serif`;
  ctx.textAlign = "right";
  ctx.textBaseline = "alphabetic";
  ctx.fillText("”", layout.outerPadding + layout.width - layout.padding, top + layout.quoteSize * 0.82);
  ctx.restore();

  // 品牌：圆角方块 π + π pi-hub
  ctx.fillStyle = accent;
  roundRectPath(ctx, left, top, layout.logoHeight, layout.logoHeight, layout.logoHeight * 0.28);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `bold ${layout.logoHeight * 0.74}px sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("π", left + layout.logoHeight / 2, top + layout.logoHeight / 2 + 1);
  ctx.fillStyle = accent;
  ctx.font = `bold ${layout.logoHeight * 0.88}px sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(layout.brand, left + layout.logoHeight + 8, top + layout.logoHeight / 2 + 1);

  // 正文
  ctx.fillStyle = fg;
  ctx.font = bodyFont;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  const bodyTop = top + layout.logoHeight + layout.sectionGap;
  lines.forEach((line, index) => {
    ctx.fillText(line, left, bodyTop + index * layout.bodyLineHeight);
  });

  // 分隔线
  const dividerY = bodyTop + bodyH + layout.dividerGap;
  ctx.save();
  ctx.globalAlpha = 0.12;
  ctx.fillStyle = fg;
  ctx.fillRect(left, dividerY, contentW, 1);
  ctx.restore();

  // 摘录日期 + 声明
  ctx.fillStyle = fg;
  ctx.font = `${layout.dateFontSize}px sans-serif`;
  ctx.textBaseline = "top";
  ctx.fillText(t("shareCard.excerptDate", { date: model.date }), left, dividerY + layout.dividerGap);
  ctx.fillStyle = fgDim;
  ctx.font = `${layout.disclaimerFontSize}px sans-serif`;
  ctx.fillText(t("shareCard.disclaimer"), left, dividerY + layout.dividerGap + dateH);
  return { width: totalW, height: totalH };
}

function shareCardPngName(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `pi-hub-share-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.png`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function canvasBlob(canvas) {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob === "function") canvas.toBlob((blob) => resolve(blob), "image/png");
    else resolve(null);
  });
}

/** 打开摘录图片分享预览（由选中文本「分享」调用）。 */
export function openShareCard(text) {
  const model = shareCardModel({ text, date: shareCardDate() });
  if (!model) {
    toast(t("dialogs.shareEmpty"));
    return;
  }
  const canvas = $("share-card-canvas");
  if (!canvas) return;
  drawShareCardCanvas(canvas, model);
  shareCardBlob = null;
  openModal("share-card");
}

export function closeShareCard() {
  shareCardBlob = null;
  closeModal("share-card");
}

registerModalCloser("share-card", closeShareCard);

async function saveShareCardImage() {
  const canvas = $("share-card-canvas");
  if (!canvas) return;
  try {
    const blob = shareCardBlob ?? (await canvasBlob(canvas));
    if (!blob) throw new Error(t("shareCard.saveFailed"));
    shareCardBlob = blob;
    const name = shareCardPngName();
    // 薄壳（E-T7-5）：blob: 下载被 DownloadListener 拒（静默失效）⇒ 有 shareFile 桥走系统分享/保存面板
    if (hasShellShareFile()) {
      const shared = await shareFile(new File([blob], name, { type: "image/png" }), t("shareCard.title"));
      if (!shared.ok) showError(t("shareCard.saveFailed", { message: t(shareFailureKey(shared.reason)) }));
      else toast(t("shell.shareToSystem"));
      return;
    }
    downloadBlob(blob, name);
    toast(t("shareCard.saved"));
  } catch (err) {
    showError(t("shareCard.saveFailed", { message: err?.message ?? "" }));
  }
}

async function shareShareCardImage() {
  const canvas = $("share-card-canvas");
  if (!canvas) return;
  try {
    const blob = shareCardBlob ?? (await canvasBlob(canvas));
    if (!blob) throw new Error(t("shareCard.shareFailed"));
    shareCardBlob = blob;
    const file = new File([blob], shareCardPngName(), { type: "image/png" });
    if (canShareFiles([file])) {
      // 薄壳桥回 ok:false（MIME/大小/落盘被拒）也要可见提示，不能静默失败
      const shared = await shareFile(file, t("shareCard.title"));
      if (!shared.ok) showError(t("shareCard.shareFailed", { message: t(shareFailureKey(shared.reason)) }));
      return;
    }
    downloadBlob(blob, file.name);
    toast(t("shareCard.saved"));
  } catch (err) {
    if (err?.name === "AbortError") return;
    showError(t("shareCard.shareFailed", { message: err?.message ?? "" }));
  }
}

function hideSelectionBar() {
  const bar = $("text-selection-bar");
  if (bar) bar.hidden = true;
}

function selectionInsideMessages(sel) {
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const text = String(sel.toString() ?? "").trim();
  if (!text) return null;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  if (!el?.closest?.("#messages")) return null;
  if (el.closest?.(".share-card, #text-selection-bar")) return null;
  return { text, range, el };
}

function showSelectionBar() {
  const bar = $("text-selection-bar");
  if (!bar) return;
  const sel = window.getSelection();
  const hit = selectionInsideMessages(sel);
  if (!hit) {
    hideSelectionBar();
    return;
  }
  const msg = hit.el.closest(".msg");
  selectionOwner = msg ?? null;
  bar.hidden = false;
  const rect = hit.range.getBoundingClientRect();
  const barRect = bar.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left + rect.width / 2 - barRect.width / 2, window.innerWidth - barRect.width - 8));
  const above = rect.top - barRect.height - 10;
  const top = above >= 8 ? above : Math.min(rect.bottom + 10, window.innerHeight - barRect.height - 8);
  bar.style.left = `${Math.round(left)}px`;
  bar.style.top = `${Math.round(top)}px`;
}

function selectAllInOwner() {
  const target = selectionOwner ?? document.querySelector("#messages .msg");
  if (!target) return;
  const range = document.createRange();
  range.selectNodeContents(target);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  showSelectionBar();
}

/** 绑定文本选择浮条 + 分享卡片弹层（由 selection.js#bindSelection 调一次）。 */
export function bindShareCard() {
  if (bound) return;
  bound = true;
  const bar = $("text-selection-bar");
  bar?.addEventListener("pointerdown", (event) => event.preventDefault());
  bar?.addEventListener("click", async (event) => {
    const btn = event.target.closest?.("[data-sel-act]");
    if (!btn) return;
    const act = btn.dataset.selAct;
    event.preventDefault();
    event.stopPropagation();
    const sel = window.getSelection();
    const hit = selectionInsideMessages(sel);
    if (act === "copy") {
      if (!hit) return;
      const ok = await copyText(hit.text);
      toast(t(ok ? "selection.copied" : "dialogs.copyFailed"));
      hideSelectionBar();
    } else if (act === "all") {
      selectAllInOwner();
    } else if (act === "share") {
      if (!hit) return;
      openShareCard(hit.text);
      hideSelectionBar();
    }
  });
  const modal = $("share-card");
  modal?.addEventListener("click", (event) => {
    if (event.target === modal) {
      closeShareCard();
      return;
    }
    const btn = event.target.closest?.("[data-share-card-act]");
    if (!btn) return;
    if (btn.dataset.shareCardAct === "share") shareShareCardImage();
    else if (btn.dataset.shareCardAct === "save") saveShareCardImage();
  });
  document.addEventListener("selectionchange", () => {
    if (!state?.sessionId && !$("messages")) return;
    const modal = $("share-card");
    if (modal && !modal.hidden) return;
    showSelectionBar();
  });
  document.addEventListener("pointerdown", (event) => {
    if (bar?.contains(event.target)) return;
    if (event.target?.closest?.("#text-selection-bar")) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) hideSelectionBar();
    }, 0);
  });
  document.addEventListener("scroll", hideSelectionBar, true);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const modal = $("share-card");
    if (modal && !modal.hidden) {
      event.stopPropagation();
      closeShareCard();
    } else {
      hideSelectionBar();
    }
  }, true);
  shareCardBlob = null;
}
