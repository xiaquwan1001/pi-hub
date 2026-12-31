// 网页端的轻量 markdown 渲染器：先转义再拼标签，代码块整体转义（无第三方依赖、无 DOM 依赖）。
// 单独成文件是为了能在 node 里直接 import 单测（`test/markdown.mjs`），app.js 只负责挂载。
"use strict";

import { t } from "./i18n.js";
import { endpointPath } from "./protocol-path.js";
import { findFileRefs } from "./model-filelinks.js";

/**
 * 代码块复制内容（B-30 / R2-33；跨端夹具 `code-block-copy-*`）：只给代码块原文，
 * **不含 language 标签、不包围栏、不拼行号**。输入可为 `{lang, code}` 或裸文本；`lang` 只为契约形状保留。
 * 渲染层（`message-bind.js` 的 `[data-copy]`）只调用本函数，不另写一份拼接。
 * @param {{lang?:string, code?:string}|string} [input]
 * @returns {string}
 */
export function codeBlockCopy(input = {}) {
  if (typeof input === "string") return input;
  const code = input?.code;
  return code == null ? "" : String(code);
}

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
 * 正文里的文件引用 chip（B-29，web 补 + 修 X16 假绿）：`findFileRefs` 认出来的绝对路径 → `/v1/files` 链接。
 * 与安卓 `FileLinks.kt` 同判据（只认绝对路径/文件 `file://`、扩展名白名单、去尾标点、保序去重）。
 * 无引用返回空串（不占位）。`href` 保留同源链接供复制/中键；左键由 `message-bind.js` 用现有委托
 * 拦截并走与附件卡片一致的已鉴权预览链路（不再让浏览器直接导航到 403 JSON 错误页）。
 * `data-file-path`/`data-file-name` 是拦截后的目标来源（与 `attachments.js#openDraftAttachment` 同一入口）。
 */
function fileChipsHtml(source) {
  const refs = findFileRefs(source, null);
  if (!refs.length) return "";
  const chips = refs
    .map((ref) => {
      const href = `${endpointPath("files")}?path=${encodeURIComponent(ref.path)}&download=1`;
      return `<a class="file-chip" href="${escapeHtml(href)}" data-file-path="${escapeHtml(ref.path)}" data-file-name="${escapeHtml(ref.name)}" download="${escapeHtml(ref.name)}" title="${escapeHtml(ref.path)}">${escapeHtml(ref.name)}</a>`;
    })
    .join("");
  return `<div class="file-chips">${chips}</div>`;
}

// ---- 子代理 acceptance-report 报告块的识别（纯函数；test/markdown.mjs 直接单测） ----
// 元数据来路：pi-subagents 的 Acceptance Contract 让子代理在汇报末尾附一份结构化报告；
// 真实会话里模型并不总按模板加 ```acceptance-report 围栏——观测到三种形态：
//   ① 规范围栏（```acceptance-report）  ② 无语言围栏（``` 后首行 `acceptance-report`，或 ```json）
//   ③ 完全没围栏的 `{{ ... }}` / `{ ... }` 裸 JSON（2026-12-25 用户截图）。
// 报告是给父会话流水线看的，不是给用户读的正文：渲染层一律整块隐藏，正文前后原样保留。
// 判据只认**整份报告**（`criteriaSatisfied` + 至少一个报告字段/包装键），单个字段命中不算，
// 以免误伤普通 JSON 正文与提到了 `criteriaSatisfied` 的说明文字。
const ACCEPTANCE_REPORT_FIELDS = new Set([
  "changedFiles",
  "changed_files",
  "testsAddedOrUpdated",
  "tests_added_or_updated",
  "commandsRun",
  "commands_run",
  "validationOutput",
  "validation_output",
  "residualRisks",
  "residual_risks",
  "noStagedFiles",
  "no_staged_files",
  "diffSummary",
  "diff_summary",
  "reviewFindings",
  "review_findings",
  "manualNotes",
  "manual_notes",
]);
const ACCEPTANCE_REPORT_WRAPPERS = new Set(["acceptance", "acceptance-report", "acceptance_report", "acceptanceReport"]);
/** 未加围栏的裸报告块最多扫这么多行（防超长正文里从早段 `{` 一路 O(n²) 扫到尾）。 */
const UNFENCED_REPORT_MAX_LINES = 2000;

/** 报告字段判据（纯函数）：对象有 `criteriaSatisfied`（或 snake 写法）且至少一个报告字段，
 *  或只有单个包装键（`acceptanceReport` 等）且内层也是报告 ⇒ 是整份报告。坏入参一律 false。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isAcceptanceReport(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 1 && ACCEPTANCE_REPORT_WRAPPERS.has(keys[0])) return isAcceptanceReport(value[keys[0]]);
  const hasCriteria = "criteriaSatisfied" in value || "criteria_satisfied" in value;
  if (!hasCriteria) return false;
  return keys.some((key) => ACCEPTANCE_REPORT_FIELDS.has(key));
}

/** 把一段文本解析成报告对象（纯函数）：只认完整 JSON 对象；`{{ ... }}` 的双大括号写法先剥一层
 *  （观测到的真实误写法，JSON.parse 不接受）；解析失败/不是报告形状 ⇒ null，绝不抛。
 * @param {unknown} text
 * @returns {object|null}
 */
export function parseAcceptanceReport(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const candidates = [];
  if (trimmed.startsWith("{{") && trimmed.endsWith("}}")) candidates.push(trimmed.slice(1, -1));
  candidates.push(trimmed);
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (isAcceptanceReport(value)) return value;
    } catch {
      // 不是合法 JSON：按普通正文渲染，不猜
    }
  }
  return null;
}

/** 闭合围栏的块体是不是整块 acceptance-report：首行标记词 `acceptance-report` 且后随报告，或块体本身就是报告。*/
function isAcceptanceReportBody(body) {
  const lines = String(body ?? "").split("\n");
  const firstIndex = lines.findIndex((line) => line.trim() !== "");
  if (firstIndex < 0) return false;
  const first = lines[firstIndex].trim().toLowerCase();
  if (first === "acceptance-report" || first === "acceptance_report") {
    return parseAcceptanceReport(lines.slice(firstIndex + 1).join("\n")) !== null;
  }
  return parseAcceptanceReport(lines.join("\n")) !== null;
}

/**
 * 探测未加围栏的裸报告块（`{` / `{{` 开头、`}` / `}}`（可带尾逗号）收尾）：返回块结束下标（不含），
 * 不是报告 ⇒ -1（调用方按普通正文渲染）。按行累积、只在闭括号行尝试解析，嵌套 `}` 不会提前截断。
 * @param {string[]} lines
 * @param {number} start 起始行下标
 */
function unfencedAcceptanceReportEnd(lines, start) {
  const first = String(lines?.[start] ?? "").trim();
  if (!first.startsWith("{")) return -1;
  // 单行写法（`{...}` / `{{...}}` 全在一行）
  if (first.endsWith("}") && parseAcceptanceReport(first) !== null) return start + 1;
  if (first !== "{" && first !== "{{") return -1;
  const body = [first];
  const limit = Math.min(lines.length, start + UNFENCED_REPORT_MAX_LINES);
  for (let i = start + 1; i < limit; i += 1) {
    const line = String(lines[i] ?? "");
    body.push(line);
    const trimmed = line.trim();
    if (/^\}\}?,?$/.test(trimmed) && parseAcceptanceReport(body.join("\n")) !== null) return i + 1;
  }
  return -1;
}

// ---- 列表（嵌套结构 + 保留源序数） ----
// 旧实现只吃「同一缩进层的连续同级标记行」：缩进子列表会打断父列表，且 `<ol>` 从不写 start，
// 于是「编号项 + 缩进子列表 + 下一编号项」会把每个编号项拆成各自从 1 开始的 `<ol>`。
// 这里按缩进递归解析嵌套列表，并用 `start` / `<li value>` 保留用户书写的序数（属性只由解析出的数字生成）。
const LIST_ITEM_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;

function indentWidth(ws) {
  let width = 0;
  for (const ch of ws) width += ch === "\t" ? 4 : 1;
  return width;
}

/** 解析一行列表项；分隔线优先级高于列表（与主循环一致），非列表行返回 null。 */
function matchListItem(line) {
  if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) return null;
  const m = LIST_ITEM_RE.exec(line);
  if (!m) return null;
  const ordered = /\d/.test(m[2][0]);
  return {
    indent: indentWidth(m[1]),
    ordered,
    number: ordered ? Number.parseInt(m[2], 10) : null,
    text: m[3],
  };
}

/** 从 baseIndent 的列表项开始解析整段列表；返回 HTML 与下一待处理行下标。 */
function parseList(lines, startIndex, baseIndent, ordered) {
  const items = [];
  let i = startIndex;
  while (i < lines.length) {
    const item = matchListItem(lines[i]);
    if (!item || item.indent !== baseIndent || item.ordered !== ordered) break;
    i += 1;
    const parts = [inlineMarkdown(escapeHtml(item.text))];
    while (i < lines.length) {
      if (/^\s*$/.test(lines[i])) {
        let j = i;
        while (j < lines.length && /^\s*$/.test(lines[j])) j += 1;
        const next = j < lines.length ? matchListItem(lines[j]) : null;
        if (next && next.indent > baseIndent) {
          const nested = parseList(lines, j, next.indent, next.ordered);
          parts.push(nested.html);
          i = nested.next;
          continue;
        }
        break;
      }
      const next = matchListItem(lines[i]);
      if (next && next.indent > baseIndent) {
        const nested = parseList(lines, i, next.indent, next.ordered);
        parts.push(nested.html);
        i = nested.next;
        continue;
      }
      if (!next && indentWidth((lines[i].match(/^[ \t]*/) || [""])[0]) > baseIndent) {
        // 缩进的续行归当前列表项；仍经 escapeHtml + inlineMarkdown，不拼原始 HTML。
        parts.push(`<br>${inlineMarkdown(escapeHtml(lines[i].trim()))}`);
        i += 1;
        continue;
      }
      break;
    }
    items.push({ html: parts.join(""), number: item.number });
    // 空行后若仍是同一层级的同类列表项，算同一张列表（loose list），不拆成多个 <ol>/<ul>。
    let j = i;
    while (j < lines.length && /^\s*$/.test(lines[j])) j += 1;
    const next = j < lines.length ? matchListItem(lines[j]) : null;
    if (next && next.indent === baseIndent && next.ordered === ordered) {
      i = j;
      continue;
    }
    break;
  }
  // 有序列表：首项不是 1 用 <ol start>；中间跳号（用户写 1/3/5 或列表被拆段）用 <li value> 保留源序数。
  const startAttr = ordered && items.length && items[0].number !== 1 ? ` start="${items[0].number}"` : "";
  const tag = ordered ? "ol" : "ul";
  const liHtml = items
    .map((item, index) => {
      const valueAttr = ordered && item.number !== items[0].number + index ? ` value="${item.number}"` : "";
      return `<li${valueAttr}>${item.html}</li>`;
    })
    .join("");
  return { html: `<${tag}${startAttr}>${liHtml}</${tag}>`, next: i };
}

/**
 * 渲染 markdown 为 HTML 字符串。
 * `options.role` 是调用方语义（消息角色）：只有 `"assistant"` 正文按 acceptance 报告形态隐藏；
 * user / system 与未声明角色一律按普通内容渲染（W1 报告形 JSON/代码示例不再误藏）。
 * @param {string} source
 * @param {{role?: string}} [options]
 * @returns {string}
 */
export function renderMarkdown(source, options = {}) {
  const hideAcceptanceReport = options?.role === "assistant";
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
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const closing = new RegExp(`^\\s{0,3}${marker}{${fence[1].length},}\\s*$`);
        if (closing.test(lines[i])) {
          i += 1;
          closed = true;
          break;
        }
        body.push(lines[i]);
        i += 1;
      }
      // 子代理 acceptance 模式的报告块是给流水线看的元数据，不是给用户的正文：整块隐藏。
      // 只隐藏**闭合**的围栏：未闭合的按普通代码块渲染到文末，避免把后文误吞掉。
      // 除规范语言标记外，块体本身是整份报告（无语言围栏里的 `acceptance-report` 首行 / ```json）同样隐藏。
      if (hideAcceptanceReport && closed && (lang.toLowerCase() === "acceptance-report" || isAcceptanceReportBody(body.join("\n")))) continue;
      out.push(
        `<div class="code-card"><div class="code-head"><span>${escapeHtml(lang || "code")}</span>` +
          `<button type="button" class="copy" data-copy>${t("markdown.copy")}</button></div>` +
          `<pre><code>${escapeHtml(body.join("\n"))}</code></pre></div>`,
      );
      continue;
    }

    // 没加围栏的裸报告块（`{{ ... }}` / `{ ... }`）：整份报告才隐藏，解析不出或未闭合就当普通正文。
    const reportEnd = hideAcceptanceReport ? unfencedAcceptanceReportEnd(lines, i) : -1;
    if (reportEnd > i) {
      flush();
      i = reportEnd;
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

    const firstItem = matchListItem(line);
    if (firstItem && firstItem.indent <= 3) {
      flush();
      const list = parseList(lines, i, firstItem.indent, firstItem.ordered);
      out.push(list.html);
      i = list.next;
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
  return out.join("") + fileChipsHtml(source);
}
