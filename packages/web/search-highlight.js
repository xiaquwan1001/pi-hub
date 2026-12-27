// 搜索高亮安全渲染小件：只用 DOM 文本节点 + <mark class="search-hit">，绝不拼 innerHTML。
// 切分判定在 DOM-free 叶子 search-hits.js（highlightParts / snippetParts），这里只负责造节点。
import { highlightParts, snippetParts } from "./search-hits.js";

function appendParts(el, parts) {
  if (!el) return;
  el.textContent = "";
  for (const part of parts) {
    if (!part?.text) continue;
    if (!part.hit) {
      el.append(document.createTextNode(part.text));
      continue;
    }
    const mark = document.createElement("mark");
    mark.className = "search-hit";
    mark.textContent = part.text;
    el.append(mark);
  }
}

/**
 * 把 `text` 按 `needle` 大小写不敏感高亮写入 `el`（清空原内容后重建）。
 * @param {HTMLElement|null} el
 * @param {unknown} text
 * @param {unknown} needle
 */
export function appendHighlightedText(el, text, needle) {
  appendParts(el, highlightParts(text, needle));
}

/**
 * 把服务端片段按 matchStart/matchLen 偏移高亮写入 `el`（偏移坏值降级整段普通文本）。
 * @param {HTMLElement|null} el
 * @param {unknown} snippet
 * @param {unknown} matchStart
 * @param {unknown} matchLen
 */
export function appendHighlightedSnippet(el, snippet, matchStart, matchLen) {
  appendParts(el, snippetParts(snippet, matchStart, matchLen));
}
