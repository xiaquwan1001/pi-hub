#!/usr/bin/env node
// web/markdown.js 的单测：表格必须真出 <table>/<th>（网页端此前表格没线是 CSS 问题，
// 但渲染器本身也要证明结构对：表头/单元格/对齐/转义/竖线转义/代码块优先）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  renderMarkdown,
  isTableSeparator,
  escapeHtml,
  isAcceptanceReport,
  parseAcceptanceReport,
} from "../packages/web/markdown.js";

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

// 9) L1（生成侧列数一致）：任何表格源渲染后，每个 <tr> 的 <td> 数 === <thead> 的 <th> 数。
//    真因见 docs/archive/web-fix-r2/RESEARCH.md §3：`--lane lsa|all` 的竖线在行内代码里，
//    旧 splitRow 照样切 ⇒ 该行 3 个 <td> 对 2 个 <th> ⇒ 浏览器摊出「无表头的第三列」。
const columnCounts = (html) => {
  const head = /<thead>([\s\S]*?)<\/thead>/.exec(html);
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html);
  return {
    th: head ? (head[1].match(/<th\b/g) ?? []).length : 0,
    rows: body ? (body[1].match(/<tr>[\s\S]*?<\/tr>/g) ?? []).map((r) => (r.match(/<td\b/g) ?? []).length) : [],
  };
};

const L1_CASES = [
  {
    name: "L1 行内代码里的 | 不切分（2 列表头 ⇒ 每行 2 格）",
    source: ["| 前置件 | 内容 |", "|---|---|", "| `gate.sh` | `--lane lsa|all`，三态退出码 |"].join("\n"),
    expect: (html, counts) => counts.th === 2 && html.includes("<code>--lane lsa|all</code>"),
  },
  {
    name: "L1 表头格子里的 `x|y` 仍是 2 列、第二格是 <code>x|y</code>",
    source: ["| a | `x|y` |", "| --- | --- |", "| 1 | 2 |"].join("\n"),
    expect: (html, counts) => counts.th === 2 && html.includes("<th><code>x|y</code></th>"),
  },
  {
    name: "L1 行内代码里的 \\| 也是 2 列、代码里是 x|y",
    source: ["| a | `x\\|y` |", "| --- | --- |", "| 1 | 2 |"].join("\n"),
    expect: (html, counts) => counts.th === 2 && html.includes("<code>x|y</code>"),
  },
  {
    name: "L1 多余单元格并回最后一格（保留原文本、不多出无表头列）",
    source: ["| a | b |", "| --- | --- |", "| 1 | 2 | 3 |"].join("\n"),
    expect: (html, counts) => counts.th === 2 && counts.rows.join() === "2" && html.includes("<td>2 | 3</td>"),
  },
  {
    name: "L1 少于表头补空 <td>",
    source: ["| a | b | c |", "| --- | --- | --- |", "| 1 |"].join("\n"),
    expect: (html, counts) => counts.th === 3 && counts.rows.join() === "3" && html.includes("<td>1</td><td></td><td></td>"),
  },
  {
    name: "L1 RESEARCH §3.1 那条真表格：4 行全 2 格",
    source: [
      "| 前置件 | 内容 |",
      "|---|---|",
      "| `PLAN.md` | §1 冻结口径 R1–R5 |",
      "| `LANE.md` | L-SA 6 张子单 + 文件边界 |",
      "| `gate.sh` | `--lane lsa|all`，三态退出码；lsa = web-model±selftest |",
    ].join("\n"),
    expect: (html, counts) => counts.th === 2 && counts.rows.join() === "2,2,2",
  },
];

/** L1 判据本体：所有行 td 数 === th 数，且该用例自己的期望成立。 */
function l1Verdict(md, testCase) {
  const html = md.renderMarkdown(testCase.source);
  const counts = columnCounts(html);
  const ok = counts.th > 0 && counts.rows.length > 0 && counts.rows.every((n) => n === counts.th) && testCase.expect(html, counts);
  return { ok, detail: `th=${counts.th} td=[${counts.rows.join(",")}]` };
}

for (const testCase of L1_CASES) {
  const verdict = l1Verdict({ renderMarkdown }, testCase);
  check(testCase.name, verdict.ok, verdict.ok ? "" : verdict.detail);
}

// 10) L2 的生成侧前提：表格必须仍包在 .table-wrap 里（横向滚动的 overflow 守卫在 web/style.css），
//     且渲染器不自己写宽度/max-width —— 换了人把布局硬编进 HTML，这里先红。
//     （真 DOM 版 L2“table 不出气泡”由父会话整合时补，纯函数层只能守结构。）
const wideTable = renderMarkdown(["| h1 | h2 | h3 |", "| --- | --- | --- |", `| ${"x".repeat(120)} | y | z |`].join("\n"));
check(
  "L2 宽表格仍包在 .table-wrap 里（CSS overflow 守卫的前提）",
  (wideTable.match(/<div class="table-wrap"><table>/g) ?? []).length === 1 && wideTable.includes("</table></div>"),
);
check("L2 表格不写内联宽度/max-width（列宽归 CSS）", !/\sstyle=/.test(wideTable) && !/max-width/.test(wideTable));

// 12) 列表：嵌套子列表不打断父列表；有序列表保留源序数
//     （用户截图：每个「1. 条目」下有缩进子项目符号，导致每个编号项都显示成 1.）。
const LIST_CASES = [
  {
    name: "列表：编号项 + 缩进子列表 + 下一编号项仍是同一 <ol>（不各自从 1 重开）",
    source: ["1. 第一项", "   - 子项 A", "   - 子项 B", "2. 第二项", "   - 子项 C", "3. 第三项"].join("\n"),
    expect: (html) =>
      (html.match(/<ol/g) ?? []).length === 1 &&
      html.includes("<ol><li>第一项<ul><li>子项 A</li><li>子项 B</li></ul></li><li>第二项<ul><li>子项 C</li></ul></li><li>第三项</li></ol>") &&
      !html.includes("<ol start=") &&
      !html.includes("value="),
  },
  {
    name: "列表：4 空格缩进子列表也归入父项（嵌套有序）",
    source: ["1. 顶层", "    1. 子一", "    2. 子二", "2. 下一项"].join("\n"),
    expect: (html) => html.includes("<ol><li>顶层<ol><li>子一</li><li>子二</li></ol></li><li>下一项</li></ol>"),
  },
  {
    name: "列表：从 2. 开始写 <ol start=\"2\">（不把首项改回 1）",
    source: ["2. 第二", "3. 第三"].join("\n"),
    expect: (html) => html.includes('<ol start="2"><li>第二</li><li>第三</li></ol>'),
  },
  {
    name: "列表：跳号（1. / 3.）用 <li value> 保留源序数",
    source: ["1. 一", "3. 三", "4. 四"].join("\n"),
    expect: (html) => html.includes('<ol><li>一</li><li value="3">三</li><li value="4">四</li></ol>'),
  },
  {
    name: "列表：空行后同层继续编号仍是同一 <ol>",
    source: ["1. 一", "", "2. 二", "", "3. 三"].join("\n"),
    expect: (html) => (html.match(/<ol/g) ?? []).length === 1 && html.includes("<ol><li>一</li><li>二</li><li>三</li></ol>"),
  },
  {
    name: "列表：被正文打断后的新有序列表保留起始序号（<ol start>）",
    source: ["1. 一", "正文段落", "3. 三"].join("\n"),
    expect: (html) => html.includes("<p>正文段落</p>") && html.includes('<ol start="3"><li>三</li></ol>'),
  },
  {
    name: "列表：嵌套项仍走 escapeHtml + inlineMarkdown（不注入原始 HTML）",
    source: ["1. <b>x</b> `code`", "   - <img src=x onerror=alert(1)>", "2. **粗体**"].join("\n"),
    expect: (html) =>
      !html.includes("<b>") &&
      !html.includes("<img") &&
      html.includes("&lt;b&gt;x&lt;/b&gt;") &&
      html.includes("<code>code</code>") &&
      html.includes("<strong>粗体</strong>"),
  },
  {
    name: "列表：分隔线优先于列表项，不被当 ul",
    source: ["- - -", "- 真列表项"].join("\n"),
    expect: (html) => html.includes("<hr />") && html.includes("<ul><li>真列表项</li></ul>"),
  },
];

for (const testCase of LIST_CASES) {
  check(testCase.name, testCase.expect(renderMarkdown(testCase.source)));
}

// 11) 子代理 acceptance 模式的 ```acceptance-report 报告块是流水线元数据，不得暴露给用户：
//     整块（语言标题/JSON/复制按钮）都不渲染；普通 ```json 代码块不受影响；未闭合围栏不得吞后文。
//     2026-12-25 用户截图补充：真实会话里报告不一定带 ```acceptance-report 围栏——观测到
//     无语言围栏（``` 后首行 `acceptance-report` / ```json）与完全无围栏的 `{{ ... }}` 裸 JSON；
//     识别只认**整份报告**（criteriaSatisfied + 至少一个报告字段），普通 JSON/分隔线/提及词不得误伤。
const REPORT_PAYLOAD = '{"acceptanceReport":{"passed":true,"note":"secret-json-payload"}}';
const REPORT_FULL_TEXT = JSON.stringify(
  {
    criteriaSatisfied: [{ id: "criterion-1", status: "satisfied", evidence: "secret-evidence" }],
    changedFiles: ["src/secret-file.ts"],
    commandsRun: [{ command: "secret-command", result: "passed", summary: "secret-summary" }],
    noStagedFiles: true,
  },
  null,
  2,
);
// 截图里的真实写法是 `{{` 直接接 JSON 字段、`}}` 收尾（不是 `{{ {...} }}`）：取字段行拼裸块。
const REPORT_INNER_LINES = REPORT_FULL_TEXT.slice(1, -1).trim().split("\n");
const REPORT_WRAPPED_TEXT = JSON.stringify({ acceptanceReport: JSON.parse(REPORT_FULL_TEXT) }, null, 2);
const REPORT_ONE_LINE = JSON.stringify({
  criteriaSatisfied: [{ id: "criterion-1", status: "satisfied", evidence: "one-line-evidence" }],
  changedFiles: ["src/one.ts"],
  noStagedFiles: true,
});
const ACCEPTANCE_CASES = [
  {
    name: "acceptance-report 隐藏：普通 ```json 代码块照常显示",
    source: ["```json", REPORT_PAYLOAD, "```"].join("\n"),
    expect: (html) =>
      html.includes('<div class="code-card">') &&
      html.includes("<span>json</span>") &&
      html.includes("secret-json-payload") &&
      html.includes("data-copy"),
  },
  {
    name: "acceptance-report 隐藏：小写围栏整块隐藏（标题/JSON/复制按钮都不出现）",
    source: ["验收完成，正文保留。", "", "```acceptance-report", REPORT_PAYLOAD, "```", "", "后文保留"].join("\n"),
    expect: (html) =>
      html.includes("<p>验收完成，正文保留。</p>") &&
      html.includes("<p>后文保留</p>") &&
      !html.includes("code-card") &&
      !html.includes("data-copy") &&
      !html.includes("acceptance-report") &&
      !html.includes("secret-json-payload"),
  },
  {
    name: "acceptance-report 隐藏：大写 + 首尾空白 info string 也隐藏",
    source: ["```  ACCEPTANCE-REPORT  ", REPORT_PAYLOAD, "```"].join("\n"),
    expect: (html) => !html.includes("code-card") && !html.includes("secret-json-payload") && !html.includes("ACCEPTANCE-REPORT"),
  },
  {
    name: "acceptance-report 隐藏：~ 围栏同样隐藏，前后正文保留",
    source: ["前文", "", "~~~Acceptance-Report", REPORT_PAYLOAD, "~~~", "", "后文"].join("\n"),
    expect: (html) =>
      html.includes("<p>前文</p>") &&
      html.includes("<p>后文</p>") &&
      !html.includes("code-card") &&
      !html.includes("secret-json-payload") &&
      !html.includes("Acceptance-Report"),
  },
  {
    name: "acceptance-report 隐藏：未闭合围栏不误吞后文",
    source: ["```acceptance-report", REPORT_PAYLOAD, "", "后文不被吞"].join("\n"),
    expect: (html) => html.includes("后文不被吞") && html.includes("code-card"),
  },
  {
    name: "acceptance-report 隐藏：无围栏 `{{ ... }}` 裸报告块（用户截图形态）整块隐藏且正文前后保留",
    source: ["调研结论正文。", "", "---", "", "{{", ...REPORT_INNER_LINES, "}}", "", "Implemented 汇报正文。"].join("\n"),
    expect: (html) =>
      html.includes("调研结论正文。") &&
      html.includes("<hr />") &&
      html.includes("Implemented 汇报正文。") &&
      !html.includes("{{") &&
      !html.includes("}}") &&
      !html.includes("criteriaSatisfied") &&
      !html.includes("secret-evidence") &&
      !html.includes("secret-file.ts") &&
      !html.includes("secret-command"),
  },
  {
    name: "acceptance-report 隐藏：无语言围栏 + 首行 `acceptance-report` 同样隐藏",
    source: ["前文保留", "", "```", "acceptance-report", REPORT_FULL_TEXT, "```", "", "后文保留"].join("\n"),
    expect: (html) =>
      html.includes("<p>前文保留</p>") &&
      html.includes("<p>后文保留</p>") &&
      !html.includes("code-card") &&
      !html.includes("acceptance-report") &&
      !html.includes("criteriaSatisfied") &&
      !html.includes("secret-evidence"),
  },
  {
    name: "acceptance-report 隐藏：```json 围栏里整份报告也隐藏（不是任意 json 代码块）",
    source: ["前文保留", "", "```json", REPORT_FULL_TEXT, "```", "", "后文保留"].join("\n"),
    expect: (html) =>
      html.includes("<p>前文保留</p>") &&
      html.includes("<p>后文保留</p>") &&
      !html.includes("code-card") &&
      !html.includes("criteriaSatisfied") &&
      !html.includes("secret-evidence"),
  },
  {
    name: "acceptance-report 隐藏：单行 `{...}` 裸报告也隐藏（真源解析判据）",
    source: ["前文保留", "", REPORT_ONE_LINE, "", "后文保留"].join("\n"),
    expect: (html) =>
      html.includes("<p>前文保留</p>") &&
      html.includes("<p>后文保留</p>") &&
      !html.includes("criteriaSatisfied") &&
      !html.includes("one-line-evidence"),
  },
  {
    name: "acceptance-report 隐藏：`acceptanceReport` 包装键的报告同样隐藏（无围栏）",
    source: ["前文保留", "", ...REPORT_WRAPPED_TEXT.split("\n"), "", "后文保留"].join("\n"),
    expect: (html) =>
      html.includes("<p>前文保留</p>") &&
      html.includes("<p>后文保留</p>") &&
      !html.includes("criteriaSatisfied") &&
      !html.includes("secret-evidence"),
  },
  {
    name: "acceptance-report 隐藏：多段（围栏 + 裸块）都隐藏、中间正文保留",
    source: [
      "第一段保留",
      "",
      "```acceptance-report",
      REPORT_PAYLOAD,
      "```",
      "",
      "中间正文保留",
      "",
      "{{",
      ...REPORT_INNER_LINES,
      "}}",
      "",
      "结尾保留",
    ].join("\n"),
    expect: (html) =>
      html.includes("<p>第一段保留</p>") &&
      html.includes("<p>中间正文保留</p>") &&
      html.includes("<p>结尾保留</p>") &&
      !html.includes("criteriaSatisfied") &&
      !html.includes("secret-json-payload") &&
      !html.includes("secret-evidence"),
  },
  {
    name: "acceptance-report 正控：正文提及 `criteriaSatisfied` 与普通 JSON 对象不隐藏",
    source: [
      "正文提到 `criteriaSatisfied` 这个词。",
      "",
      "{",
      '  "criteriaSatisfied": [',
      '    "not-a-report"',
      "  ]",
      "}",
      "",
      "---",
      "",
      "后文保留",
    ].join("\n"),
    expect: (html) =>
      html.includes("criteriaSatisfied") &&
      html.includes("not-a-report") &&
      html.includes("<hr />") &&
      html.includes("<p>后文保留</p>"),
  },
  {
    name: "acceptance-report 正控：```json 里单个 criteriaSatisfied 字段不是报告、不得隐藏",
    source: ["```json", '{"criteriaSatisfied": false, "note": "keep-me"}', "```"].join("\n"),
    expect: (html) => html.includes("code-card") && html.includes("keep-me") && !html.includes("display-none"),
  },
  {
    name: "acceptance-report 正控：未闭合裸 `{{` 不吞后文（保持普通正文）",
    source: ["正文开头", "", "{{", '  "criteriaSatisfied": [', "", "后文不被吞"].join("\n"),
    expect: (html) => html.includes("后文不被吞") && html.includes("criteriaSatisfied"),
  },
  {
    name: "acceptance-report W1 doc（已知局限）：assistant 同形示例与真报告同字节，按 assistant 语义仍隐藏",
    source: ["结果", "", "```acceptance-report", REPORT_PAYLOAD, "```"].join("\n"),
    expect: (html) => html.includes("<p>结果</p>") && !html.includes("code-card") && !html.includes("secret-json-payload"),
  },
];

// M1（W1）：只有 assistant 正文按报告形态隐藏；user / system / 未声明角色按普通内容渲染。
const USER_DOC_SOURCE = ["示例讲解：下面是一份报告形 JSON，仅作格式说明。", "", "```acceptance-report", REPORT_PAYLOAD, "```", "", "以上示例不应消失。"].join("\n");
const NON_ASSISTANT_CASES = [
  {
    name: "M1 W1 paste：user 粘贴裸报告形 JSON 不再隐藏",
    role: "user",
    source: REPORT_FULL_TEXT,
    expect: (html) =>
      html.includes("criteriaSatisfied") && html.includes("secret-evidence") && html.includes("secret-file.ts") && !html.includes("code-card"),
  },
  {
    name: "M1 W1 json：user ```json 报告形代码块可见可复制",
    role: "user",
    source: ["```json", REPORT_FULL_TEXT, "```"].join("\n"),
    expect: (html) =>
      html.includes("code-card") &&
      html.includes("data-copy") &&
      html.includes("<span>json</span>") &&
      html.includes("criteriaSatisfied") &&
      html.includes("secret-evidence"),
  },
  {
    name: "M1 W1 bad：user 的 ```acceptance-report 非 JSON 围栏也不再被藏",
    role: "user",
    source: ["```acceptance-report", "demo", "```"].join("\n"),
    expect: (html) =>
      html.includes("code-card") &&
      html.includes("data-copy") &&
      html.includes("<span>acceptance-report</span>") &&
      html.includes("demo"),
  },
  {
    name: "M1 W1 doc（示例讲解）：user 正文里的报告形围栏照常显示",
    role: "user",
    source: USER_DOC_SOURCE,
    expect: (html) =>
      html.includes("示例讲解") &&
      html.includes("以上示例不应消失") &&
      html.includes("code-card") &&
      html.includes("data-copy") &&
      html.includes("secret-json-payload"),
  },
  {
    name: "M1 system 条：报告形裸 JSON 不被隐藏",
    role: "system",
    source: REPORT_FULL_TEXT,
    expect: (html) => html.includes("criteriaSatisfied") && html.includes("secret-evidence"),
  },
  {
    name: "M1 未声明角色：默认按普通内容渲染（不隐式隐藏用户内容）",
    source: REPORT_FULL_TEXT,
    expect: (html) => html.includes("criteriaSatisfied") && html.includes("secret-evidence"),
  },
];

// 纯函数判据（跨端/下游复用的形状识别）：整份报告才 true，坏入参/单个字段不误判。
check("isAcceptanceReport：整份报告 true", isAcceptanceReport(JSON.parse(REPORT_FULL_TEXT)) === true);
check(
  "isAcceptanceReport：acceptanceReport 包装键也 true",
  isAcceptanceReport({ acceptanceReport: JSON.parse(REPORT_FULL_TEXT) }) === true,
);
check(
  "isAcceptanceReport：只有 criteriaSatisfied 不算报告",
  isAcceptanceReport({ criteriaSatisfied: [{ id: "c1" }] }) === false,
);
check("isAcceptanceReport：坏入参不抛且 false", isAcceptanceReport(null) === false && isAcceptanceReport("x") === false);
check(
  "parseAcceptanceReport：`{{ ... }}` 剥一层后可解析",
  parseAcceptanceReport(`{{\n${REPORT_FULL_TEXT.slice(1, -1).trim()}\n}}`)?.criteriaSatisfied?.[0]?.id === "criterion-1",
);
check("parseAcceptanceReport：非报告 JSON 返回 null", parseAcceptanceReport('{"a":1}') === null);

for (const testCase of ACCEPTANCE_CASES) {
  const html = renderMarkdown(testCase.source, { role: "assistant" });
  check(testCase.name, testCase.expect(html));
}
for (const testCase of NON_ASSISTANT_CASES) {
  const html = testCase.role ? renderMarkdown(testCase.source, { role: testCase.role }) : renderMarkdown(testCase.source);
  check(testCase.name, testCase.expect(html));
}

/** 阴对判定用：把所有 L1 + acceptance 用例的红色名字收集齐。 */
const allRed = (md) => {
  const red = L1_CASES.filter((c) => !l1Verdict(md, c).ok).map((c) => c.name);
  for (const testCase of ACCEPTANCE_CASES) {
    if (!testCase.expect(md.renderMarkdown(testCase.source, { role: "assistant" }))) red.push(testCase.name);
  }
  for (const testCase of NON_ASSISTANT_CASES) {
    const options = testCase.role ? { role: testCase.role } : undefined;
    if (!testCase.expect(md.renderMarkdown(testCase.source, options))) red.push(testCase.name);
  }
  for (const testCase of LIST_CASES) {
    if (!testCase.expect(md.renderMarkdown(testCase.source))) red.push(testCase.name);
  }
  return red;
};

// --selftest：四组阴对，把 web/markdown.js 拷到临时目录打坏，对应用例必须各自变红。
if (process.argv.includes("--selftest")) {
  const HUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const MD_FILE = path.join(HUB, "packages", "web", "markdown.js");
  const MUTANTS = [
    {
      name: "阴对① 删掉行内代码保护（回到 split(/(?<!\\\\)\\|/)）",
      from: "return splitRowCells(body).map((c) => c.trim());",
      to: String.raw`return body.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));`,
      mustFail: ["L1 行内代码里的 | 不切分（2 列表头 ⇒ 每行 2 格）", "L1 表头格子里的 `x|y` 仍是 2 列、第二格是 <code>x|y</code>"],
    },
    {
      name: "阴对② 停用列数归一",
      from: "const cells = normalizeCells(splitRow(lines[i]), head.length);",
      to: "const cells = splitRow(lines[i]);",
      mustFail: ["L1 多余单元格并回最后一格（保留原文本、不多出无表头列）", "L1 少于表头补空 <td>"],
    },
    {
      name: "阴对③ 停用 acceptance-report 隐藏",
      from: 'if (hideAcceptanceReport && closed && (lang.toLowerCase() === "acceptance-report" || isAcceptanceReportBody(body.join("\\n")))) continue;',
      to: 'if (hideAcceptanceReport && closed && (lang.toLowerCase() === "acceptance-report" || isAcceptanceReportBody(body.join("\\n"))) && false) continue;',
      mustFail: [
        "acceptance-report 隐藏：小写围栏整块隐藏（标题/JSON/复制按钮都不出现）",
        "acceptance-report 隐藏：大写 + 首尾空白 info string 也隐藏",
        "acceptance-report 隐藏：~ 围栏同样隐藏，前后正文保留",
        "acceptance-report 隐藏：无语言围栏 + 首行 `acceptance-report` 同样隐藏",
        "acceptance-report 隐藏：```json 围栏里整份报告也隐藏（不是任意 json 代码块）",
      ],
    },
    {
      name: "阴对④ 未闭合围栏也隐藏（会吞掉后文）",
      from: 'if (hideAcceptanceReport && closed && (lang.toLowerCase() === "acceptance-report" || isAcceptanceReportBody(body.join("\\n")))) continue;',
      to: 'if (hideAcceptanceReport && (lang.toLowerCase() === "acceptance-report" || isAcceptanceReportBody(body.join("\\n")))) continue;',
      mustFail: ["acceptance-report 隐藏：未闭合围栏不误吞后文"],
    },
    {
      name: "阴对⑤ 围栏只认语言标记、不认块体（回到只躲 ```acceptance-report）",
      from: 'if (hideAcceptanceReport && closed && (lang.toLowerCase() === "acceptance-report" || isAcceptanceReportBody(body.join("\\n")))) continue;',
      to: 'if (hideAcceptanceReport && closed && lang.toLowerCase() === "acceptance-report") continue;',
      mustFail: [
        "acceptance-report 隐藏：无语言围栏 + 首行 `acceptance-report` 同样隐藏",
        "acceptance-report 隐藏：```json 围栏里整份报告也隐藏（不是任意 json 代码块）",
      ],
    },
    {
      name: "阴对⑥ 停用无围栏裸报告块识别",
      from: "const reportEnd = hideAcceptanceReport ? unfencedAcceptanceReportEnd(lines, i) : -1;",
      to: "const reportEnd = -1;",
      mustFail: [
        "acceptance-report 隐藏：无围栏 `{{ ... }}` 裸报告块（用户截图形态）整块隐藏且正文前后保留",
        "acceptance-report 隐藏：单行 `{...}` 裸报告也隐藏（真源解析判据）",
        "acceptance-report 隐藏：`acceptanceReport` 包装键的报告同样隐藏（无围栏）",
        "acceptance-report 隐藏：多段（围栏 + 裸块）都隐藏、中间正文保留",
      ],
    },
    {
      name: "阴对⑦ 无围栏只认 `{{` 开头就整段隐藏（会吞后文）",
      from: 'if (first !== "{" && first !== "{{") return -1;',
      to: 'if (first !== "{" && first !== "{{") return -1;\n  if (first === "{{") return lines.length;',
      mustFail: ["acceptance-report 正控：未闭合裸 `{{` 不吞后文（保持普通正文）"],
    },
    {
      name: "阴对⑧ 不写 <ol start>（从 2. 开始也变 1.）",
      from: '  const startAttr = ordered && items.length && items[0].number !== 1 ? ` start="${items[0].number}"` : "";',
      to: '  const startAttr = "";',
      mustFail: ["列表：从 2. 开始写 <ol start=\"2\">（不把首项改回 1）", "列表：被正文打断后的新有序列表保留起始序号（<ol start>）"],
    },
    {
      name: "阴对⑨ 不写 <li value>（跳号被顺延）",
      from: '      const valueAttr = ordered && item.number !== items[0].number + index ? ` value="${item.number}"` : "";',
      to: '      const valueAttr = "";',
      mustFail: ["列表：跳号（1. / 3.）用 <li value> 保留源序数"],
    },
    {
      name: "阴对⑩ 不解析嵌套子列表（旧行为：子列表打断父列表）",
      from: "        const nested = parseList(lines, i, next.indent, next.ordered);",
      to: "        break;",
      mustFail: ["列表：编号项 + 缩进子列表 + 下一编号项仍是同一 <ol>（不各自从 1 重开）", "列表：4 空格缩进子列表也归入父项（嵌套有序）"],
    },
    {
      name: "阴对⑪ 角色门失效（user/system 也按报告形态隐藏）",
      from: 'const hideAcceptanceReport = options?.role === "assistant";',
      to: "const hideAcceptanceReport = true;",
      mustFail: [
        "M1 W1 paste：user 粘贴裸报告形 JSON 不再隐藏",
        "M1 W1 json：user ```json 报告形代码块可见可复制",
        "M1 W1 bad：user 的 ```acceptance-report 非 JSON 围栏也不再被藏",
        "M1 W1 doc（示例讲解）：user 正文里的报告形围栏照常显示",
        "M1 system 条：报告形裸 JSON 不被隐藏",
        "M1 未声明角色：默认按普通内容渲染（不隐式隐藏用户内容）",
      ],
    },
  ];

  const realRed = allRed({ renderMarkdown });
  if (realRed.length) {
    failures += 1;
    console.log(`[selftest] FAIL 真实实现已经是红的（阴对没意义）：${realRed.join(" / ")}`);
  } else {
    console.log(`[selftest] 真实实现 ${L1_CASES.length} 条 L1 + ${LIST_CASES.length} 条列表 + ${ACCEPTANCE_CASES.length} 条 acceptance 全绿（阴对才有意义）`);
  }

  const sourceText = fs.readFileSync(MD_FILE, "utf8");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-markdown-selftest-"));
  // markdown.js 依赖同目录的 i18n 运行时（`t` 及其相对依赖），阴对样本拷进临时目录时要按相对 import
  // 递归带上整条依赖链（否则 import 就 ERR_MODULE_NOT_FOUND，阴对根本跑不起来）。
  const SRC_DIR = path.dirname(MD_FILE);
  const copyDeps = (rel) => {
    const src = path.join(SRC_DIR, rel);
    const dst = path.join(tmp, rel);
    if (fs.existsSync(dst)) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    const text = fs.readFileSync(src, "utf8");
    for (const m of text.matchAll(/(?:from\s+|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
      copyDeps(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])));
    }
  };
  copyDeps("markdown.js");
  for (const [index, mutant] of MUTANTS.entries()) {
    if (!sourceText.includes(mutant.from)) {
      failures += 1;
      console.log(`[selftest] FAIL ${mutant.name} → 坏样本锚点没找到（markdown.js 改过了，阴对失效）`);
      continue;
    }
    const file = path.join(tmp, `markdown-mutant-${index}.mjs`);
    fs.writeFileSync(file, sourceText.replace(mutant.from, mutant.to));
    const loaded = await import(pathToFileURL(file).href);
    const red = allRed(loaded);
    const missed = mutant.mustFail.filter((name) => !red.includes(name));
    if (missed.length) {
      failures += 1;
      console.log(`[selftest] FAIL ${mutant.name} → 仍绿（断言没抓住：${missed.join(" / ")}）`);
    } else {
      console.log(`[selftest] OK ${mutant.name} → 红 ${red.length} 条（${red.slice(0, 2).join(" / ")}）`);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\nMARKDOWN: FAIL (${failures})` : "\nMARKDOWN: OK");
process.exit(failures ? 1 : 0);
