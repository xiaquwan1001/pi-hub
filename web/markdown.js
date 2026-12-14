// 网页端的轻量 markdown 渲染器：先转义再拼标签，代码块整体转义（无第三方依赖、无 DOM 依赖）。
// 单独成文件是为了能在 node 里直接 import 单测（`test/markdown.mjs`），app.js 只负责挂载。
"use strict";

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

function safeHref(href) {
  const raw = href.replace(/&amp;/g, "&");
  if (/^https?:\/\//i.test(raw) || /^mailto:/i.test(raw) || raw.startsWith("/")) return true;
  return false;
}

/** 输入必须是已转义文本，输出只含我们自己生成的标签。 */
export function inlineMarkdown(escaped) {
  let out = escaped;
  out = out.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[\s(])\*([^*\s][^*\n]*)\*/g, "$1<em>$2</em>");
  out = out.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label, href) =>
    safeHref(href) ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>` : label,
  );
  return out;
}

export function isTableSeparator(line) {
  return /^\s*\|?[\s:-]*-[\s|:-]*$/.test(line) && line.includes("-");
}

/**
 * 按「是否在行内代码内」切一行表格的单元格（GFM 同款）：反引号奇偶跟踪代码 span，
 * 代码里的 `|` 不切分（`` `--lane lsa|all` `` 必须留在同一格里）；代码外的 `\|` 是转义竖线。
 */
function splitRowCells(body) {
  const cells = [];
  let cell = "";
  let inCode = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "`") {
      inCode = !inCode;
      cell += ch;
      continue;
    }
    if (ch === "\\" && body[i + 1] === "|") {
      cell += "|";
      i += 1;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cell);
      cell = "";
      continue;
    }
    cell += ch;
  }
  cells.push(cell);
  return cells;
}

/** 拆一行表格：去掉首尾竖线后按单元格切（`\|` 是转义竖线，留在同一格内）。 */
function splitRow(row) {
  const body = row.replace(/^\s*\|/, "").replace(/\|\s*$/, "");
  return splitRowCells(body).map((c) => c.trim());
}

/**
 * 列数归一：表格的行只认表头列数（否则多出来的单元格会被浏览器摊成「无表头的第三列」）。
 * 多于表头 ⇒ 把溢出部分并回最后一格（保留原文本）；少于表头 ⇒ 补空格。
 */
function normalizeCells(cells, columns) {
  const out = cells.slice(0, columns);
  if (cells.length > columns) out[columns - 1] = cells.slice(columns - 1).join(" | ");
  while (out.length < columns) out.push("");
  return out;
}

// 左对齐是 CSS 默认，不写 class（HTML 更好读、少一半噪音）
const ALIGN_CLASS = { center: "al-c", right: "al-r" };

/** 分隔行 → 每列对齐（`---` 左、`:---:` 中、`---:` 右；缺省不写 class）。 */
function tableAligns(separator) {
  return splitRow(separator).map((cell) => {
    const t = cell.replace(/\s/g, "");
    const left = t.startsWith(":");
    const right = t.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

const alignClass = (align) => (ALIGN_CLASS[align] ? ` class="${ALIGN_CLASS[align]}"` : "");

/**
 * 渲染 markdown 为 HTML 字符串。
 * @param {string} source
 * @returns {string}
 */
export function renderMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length) {
      out.push(`<p>${para.map((l) => inlineMarkdown(escapeHtml(l))).join("<br>")}</p>`);
      para = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 代码块：内容整体转义，语言标记只用于角标
    const fence = /^\s{0,3}(`{3,}|~{3,})\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const marker = fence[1][0];
      const lang = fence[2] || "";
      const body = [];
      i += 1;
      while (i < lines.length) {
        const closing = new RegExp(`^\\s{0,3}${marker}{${fence[1].length},}\\s*$`);
        if (closing.test(lines[i])) {
          i += 1;
          break;
        }
        body.push(lines[i]);
        i += 1;
      }
      out.push(
        `<div class="code-card"><div class="code-head"><span>${escapeHtml(lang || "code")}</span>` +
          `<button type="button" class="copy" data-copy>复制</button></div>` +
          `<pre><code>${escapeHtml(body.join("\n"))}</code></pre></div>`,
      );
      continue;
    }

    if (/^\s*$/.test(line)) {
      flush();
      i += 1;
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(heading[1].length, 4);
      out.push(`<h${level}>${inlineMarkdown(escapeHtml(heading[2]))}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push("<hr />");
      i += 1;
      continue;
    }

    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const body = [];
      while (i < lines.length) {
        const q = /^\s{0,3}>\s?(.*)$/.exec(lines[i]);
        if (!q) break;
        body.push(q[1]);
        i += 1;
      }
      out.push(`<blockquote>${inlineMarkdown(escapeHtml(body.join("\n")))}</blockquote>`);
      continue;
    }

    const bullet = /^\s{0,3}([-*+])\s+(.*)$/.exec(line);
    const numbered = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flush();
      const ordered = Boolean(numbered);
      const items = [];
      while (i < lines.length) {
        const b = ordered ? /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/.exec(lines[i]) : /^\s{0,3}([-*+])\s+(.*)$/.exec(lines[i]);
        if (!b) break;
        items.push(`<li>${inlineMarkdown(escapeHtml(b[2]))}</li>`);
        i += 1;
      }
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
      continue;
    }

    // 表格：表头 + 分隔行才认，否则按普通段落
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flush();
      const aligns = tableAligns(lines[i + 1]);
      const cell = (tag, text, index) => `<${tag}${alignClass(aligns[index])}>${inlineMarkdown(escapeHtml(text))}</${tag}>`;
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && !/^\s*$/.test(lines[i])) {
        const cells = normalizeCells(splitRow(lines[i]), head.length);
        rows.push(`<tr>${cells.map((c, n) => cell("td", c, n)).join("")}</tr>`);
        i += 1;
      }
      // 宽表格（多列/长内容）靠外层 .table-wrap 横向滚动，不撑破消息气泡
      const headHtml = head.map((c, n) => cell("th", c, n)).join("");
      out.push(
        `<div class="table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`,
      );
      continue;
    }

    para.push(line);
    i += 1;
  }
  flush();
  return out.join("");
}
