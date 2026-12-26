// 分享摘录图片卡片的纯模型 + 统一排版规范（B-37，与安卓 `ShareCard.kt` 同源）。
// 意图：选中/摘录文本 → 归一化摘录 → 深色引用卡片（品牌、引号、正文、摘录日期、AI 仅供参考）
// → 客户端按同一套排版常量生成 PNG 预览图并分享/保存。
// 纯函数模块（DOM-free）：渲染层 `share-card.js` 只调用；共享夹具 `share-card-*`。

export const SHARE_CARD_MAX_CHARS = 1200;

/** 摘录归一：统一换行、去行尾空白、整体 trim；空/纯空白返回 null；超长截断加 `…`。 */
export function shareCardExcerpt(raw, maxChars = SHARE_CARD_MAX_CHARS) {
  const normalized = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n")
    .trim();
  if (!normalized) return null;
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : SHARE_CARD_MAX_CHARS;
  if (normalized.length <= limit) return { text: normalized, truncated: false };
  const cut = normalized.slice(0, limit).replace(/\s+$/, "");
  return { text: `${cut}…`, truncated: true };
}

/** 分享图片卡片模型；空摘录返回 null（调用方不打开预览）。 */
export function shareCardModel(input = {}) {
  const excerpt = shareCardExcerpt(input?.text, input?.maxChars);
  if (!excerpt) return null;
  return {
    text: excerpt.text,
    date: String(input?.date ?? "").trim(),
    truncated: excerpt.truncated,
  };
}

/** 统一排版规范（网页 CSS px 与安卓 dp 同值；渲染器不得各自另写一套常量）。 */
export function shareCardLayout() {
  return {
    width: 340,
    outerPadding: 12,
    padding: 24,
    radius: 18,
    logoHeight: 22,
    quoteSize: 72,
    bodyFontSize: 16,
    bodyLineHeight: 26,
    dateFontSize: 13,
    disclaimerFontSize: 11,
    sectionGap: 18,
    dividerGap: 14,
    maxTextChars: SHARE_CARD_MAX_CHARS,
    scale: 3,
    background: "#101116",
    cardBackground: "#1c1d23",
    fg: "#f2f3f6",
    fgDim: "#9a9ba3",
    accent: "#4d6cff",
    brand: "π pi-hub",
  };
}
