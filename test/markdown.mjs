#!/usr/bin/env node
// web/markdown.js 的单测：表格必须真出 <table>/<th>（网页端此前表格没线是 CSS 问题，
// 但渲染器本身也要证明结构对：表头/单元格/对齐/转义/竖线转义/代码块优先）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderMarkdown, isTableSeparator, escapeHtml } from "../../pi-hub-web/markdown.js";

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
//    真因见 .pi/plans/web-fix-r2/RESEARCH.md §3：`--lane lsa|all` 的竖线在行内代码里，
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

// 11) 子代理 acceptance 模式的 ```acceptance-report 报告块是流水线元数据，不得暴露给用户：
//     整块（语言标题/JSON/复制按钮）都不渲染；普通 ```json 代码块不受影响；未闭合围栏不得吞后文。
const REPORT_PAYLOAD = '{"acceptanceReport":{"passed":true,"note":"secret-json-payload"}}';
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
];

for (const testCase of ACCEPTANCE_CASES) {
  const html = renderMarkdown(testCase.source);
  check(testCase.name, testCase.expect(html));
}

/** 阴对判定用：把所有 L1 + acceptance 用例的红色名字收集齐。 */
const allRed = (md) => {
  const red = L1_CASES.filter((c) => !l1Verdict(md, c).ok).map((c) => c.name);
  for (const testCase of ACCEPTANCE_CASES) {
    if (!testCase.expect(md.renderMarkdown(testCase.source))) red.push(testCase.name);
  }
  return red;
};

// --selftest：四组阴对，把 web/markdown.js 拷到临时目录打坏，对应用例必须各自变红。
if (process.argv.includes("--selftest")) {
  const HUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const MD_FILE = path.join(HUB, "..", "pi-hub-web", "markdown.js");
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
      from: 'if (closed && lang.toLowerCase() === "acceptance-report") continue;',
      to: 'if (closed && lang.toLowerCase() === "acceptance-report" && false) continue;',
      mustFail: [
        "acceptance-report 隐藏：小写围栏整块隐藏（标题/JSON/复制按钮都不出现）",
        "acceptance-report 隐藏：大写 + 首尾空白 info string 也隐藏",
        "acceptance-report 隐藏：~ 围栏同样隐藏，前后正文保留",
      ],
    },
    {
      name: "阴对④ 未闭合围栏也隐藏（会吞掉后文）",
      from: 'if (closed && lang.toLowerCase() === "acceptance-report") continue;',
      to: 'if (lang.toLowerCase() === "acceptance-report") continue;',
      mustFail: ["acceptance-report 隐藏：未闭合围栏不误吞后文"],
    },
  ];

  const realRed = allRed({ renderMarkdown });
  if (realRed.length) {
    failures += 1;
    console.log(`[selftest] FAIL 真实实现已经是红的（阴对没意义）：${realRed.join(" / ")}`);
  } else {
    console.log(`[selftest] 真实实现 ${L1_CASES.length} 条 L1 + ${ACCEPTANCE_CASES.length} 条 acceptance 全绿（阴对才有意义）`);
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
