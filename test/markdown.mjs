#!/usr/bin/env node
// web/markdown.js 的单测：表格必须真出 <table>/<th>（网页端此前表格没线是 CSS 问题，
// 但渲染器本身也要证明结构对：表头/单元格/对齐/转义/竖线转义/代码块优先）。
import { renderMarkdown, isTableSeparator, escapeHtml } from "../web/markdown.js";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// 1) 表格：表头 + 分隔行 + 数据行
const table = renderMarkdown(["| 现象 | 根因 |", "| --- | --- |", "| 表格没线 | 只有 margin |"].join("\n"));
check("表格外层有横向滚动容器", table.includes('<div class="table-wrap"><table>'));
check("表头是 <th>", table.includes("<th>现象</th>") && table.includes("<th>根因</th>"));
check("单元格是 <td>", table.includes("<td>表格没线</td>") && table.includes("<td>只有 margin</td>"));
check("表格带 thead/tbody", table.includes("<thead>") && table.includes("<tbody>"));

// 2) 对齐：:---: 居中、---: 右对齐、--- 左对齐
const aligned = renderMarkdown(["| a | b | c |", "| :---: | ---: | --- |", "| 1 | 2 | 3 |"].join("\n"));
check("居中列有 al-c", aligned.includes('<th class="al-c">a</th>') && aligned.includes('<td class="al-c">1</td>'));
check("右对齐列有 al-r", aligned.includes('<th class="al-r">b</th>') && aligned.includes('<td class="al-r">2</td>'));
check("左对齐列不写 class（CSS 默认）", aligned.includes("<th>c</th>") && aligned.includes("<td>3</td>"));

// 3) 单元格内联只走安全路径：转义 + inline
const risky = renderMarkdown(["| x | y |", "| - | - |", "| `<b>` | a\\|b |"].join("\n"));
check("单元格 HTML 被转义", risky.includes("&lt;b&gt;") && !risky.includes("<b>"));
check("单元格里的 \\| 是字面竖线", risky.includes("<td>a|b</td>"));
check("单元格里的代码仍有 code 标签", risky.includes("<code>&lt;b&gt;</code>"));

// 4) 不是表格就别乱认：只有一行带竖线、下一行不是分隔行
const notTable = renderMarkdown("a | b\nc | d");
check("无分隔行不当表格", !notTable.includes("<table>") && notTable.includes("<p>"));

// 5) 分隔行判据本身
check("isTableSeparator 认 ---", isTableSeparator("| --- | --- |") === true);
check("isTableSeparator 认 :--:", isTableSeparator("|:---:|:--|") === true);
check("isTableSeparator 不认普通行", isTableSeparator("| a | b |") === false);

// 6) 代码块优先于表格（围栏里的竖线不拆表）
const fenced = renderMarkdown(["```md", "| a | b |", "| - | - |", "```"].join("\n"));
check("代码块里的表格语法不渲染成 table", !fenced.includes("<table>") && fenced.includes("code-card"));

// 7) 表格后面接正文：表格闭合、正文成段
const mixed = renderMarkdown(["| a | b |", "| - | - |", "| 1 | 2 |", "", "下面一段话"].join("\n"));
check("表格后正文成段", mixed.includes("</table></div>") && mixed.includes("<p>下面一段话</p>"));

// 8) escapeHtml 自身
check("escapeHtml 转义四类字符", escapeHtml('<a href="x">&') === "&lt;a href=&quot;x&quot;&gt;&amp;");

console.log(failures ? `\nMARKDOWN: FAIL (${failures})` : "\nMARKDOWN: OK");
process.exit(failures ? 1 : 0);
