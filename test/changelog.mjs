#!/usr/bin/env node
// src/changelog.mjs 单测：CHANGELOG / release body → 「这一版改了什么」的纯解析。
// 为什么要钉：CLI（status/changelog）、网页横幅、`/v1/update` 三处读同一份解析，
// 解析器一坏就是三处同时说错话；「未发布」段混进来还会把没发布的改动当成已交付。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_ITEM_CHARS,
  MAX_ITEMS,
  formatChangelogLines,
  normalizeVersion,
  notesForVersion,
  parseChangelog,
  plainText,
  releaseNotesFromBody,
} from "../src/changelog.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const FIXTURE = `# 变更记录

前言不算段。

## 未发布

- 这条不该出现在任何「已发布」段里

## v0.2.0 — 2026-03-02

**第二版：用户视角的一句话标题**
- 第一条 \(\`带反引号\` 与 **粗体** 还有 [链接文字](https://example.com/x)\)
  折行续行也要并进同一条
- 第二条

## v0.1.0 - 2026-03-01

- 老版本条目
`;

// ---------- plainText / normalizeVersion ----------
check("plainText 去掉反引号/粗体/斜体并保留文字", plainText("`a` **b** *c* ~~d~~") === "a b c d");
check("plainText 链接保留文字、图片取 alt", plainText("见 [教程](https://x/y) 与 ![图](a.png)") === "见 教程 与 图");
check("plainText 压空白", plainText("a\n\n   b\tc ") === "a b c");
check("normalizeVersion 去 v、拒绝非 semver", normalizeVersion("v1.2.3") === "1.2.3" && normalizeVersion("1.2") === null && normalizeVersion("") === null);

// ---------- parseChangelog ----------
{
  const entries = parseChangelog(FIXTURE);
  check("只解析版本段（未发布段被忽略）", entries.length === 2 && entries.map((e) => e.version).join(",") === "0.2.0,0.1.0", JSON.stringify(entries.map((e) => e.version)));
  check("条目里没有未发布段的内容", !JSON.stringify(entries).includes("未发布"));
  check("日期与版本分开解析（— 与 - 都认）", entries[0].date === "2026-03-02" && entries[1].date === "2026-03-01");
  check("标题取段内第一行正文（去掉 **）", entries[0].title === "第二版：用户视角的一句话标题", entries[0].title);
  check("条目清洗成纯文本（去 markdown，链接留文字）", entries[0].items[0].includes("带反引号 与 粗体 还有 链接文字") && !entries[0].items[0].includes("**"), entries[0].items[0]);
  check("缩进折行并进同一条（不多出一条）", entries[0].items.length === 2 && entries[0].items[0].includes("折行续行也要并进同一条"), JSON.stringify(entries[0].items));
  check("空文本/无版本头不抛且为空", parseChangelog("").length === 0 && parseChangelog("# 只有标题\n正文").length === 0);
}

// ---------- 上限：条数与单条长度 ----------
{
  const many = ["## v9.9.9 — 2026-01-01", ...Array.from({ length: 30 }, (_, i) => `- 第 ${i + 1} 条`)].join("\n");
  const [entry] = parseChangelog(many);
  check(`条目最多 ${MAX_ITEMS} 条`, entry.items.length === MAX_ITEMS, String(entry.items.length));

  const long = ["## v9.9.8 — 2026-01-01", `- ${"很长的条目".repeat(200)}`].join("\n");
  const [trimmed] = parseChangelog(long);
  check(`单条截断到 ≤${MAX_ITEM_CHARS} 字符（带省略号）`, trimmed.items[0].length <= MAX_ITEM_CHARS && trimmed.items[0].endsWith("…"), String(trimmed.items[0].length));

  const longTitle = ["## v9.9.7 — 2026-01-01", `**${"标题".repeat(300)}**`, "- 一条"].join("\n");
  const [title] = parseChangelog(longTitle);
  check("标题截断到 ≤200 字符", title.title.length <= 200, String(title.title.length));
}

// ---------- notesForVersion ----------
{
  const entries = parseChangelog(FIXTURE);
  check("按版本取段（v 前缀也认）", notesForVersion(entries, "v0.1.0")?.items[0] === "老版本条目");
  check("取不到返回 null", notesForVersion(entries, "9.9.9") === null && notesForVersion(entries, null) === null && notesForVersion(null, "0.1.0") === null);
  const copy = notesForVersion(entries, "0.1.0");
  copy.items.push("外部改动");
  check("返回的是副本（调用方改它不影响解析结果）", !notesForVersion(entries, "0.1.0").items.includes("外部改动"));
}

// ---------- releaseNotesFromBody（GitHub release body） ----------
{
  const withHeader = releaseNotesFromBody("## v0.14.0 — 2026-12-07\n\n**主题**\n- 条目一\n- 条目二", "0.14.0");
  check("release body 带 ## vX 头 → 按段解析", withHeader?.version === "0.14.0" && withHeader.items.length === 2 && withHeader.title === "主题", JSON.stringify(withHeader));
  check("有版本头但缺指定版本时不冒用其他版条目", releaseNotesFromBody(FIXTURE, "0.3.0") === null);
  check("指定版本不在首段时选对版本", releaseNotesFromBody(FIXTURE, "v0.1.0")?.items[0] === "老版本条目");
  check("仅有未发布段时不把草稿当发布正文", releaseNotesFromBody("## 未发布\n- 草稿", "0.3.0") === null);

  const plain = releaseNotesFromBody("### What's Changed\n\n- 修了 A\n- 修了 B\n", "0.14.0");
  check("release body 只是普通正文 → 整篇一段", plain?.version === "0.14.0" && plain.items.length === 2, JSON.stringify(plain));
  check("空 body → null（契约 null = 没取到）", releaseNotesFromBody("", "0.14.0") === null && releaseNotesFromBody(null, "0.14.0") === null);
  check("不传版本也能解析（version 用 body 里的）", releaseNotesFromBody("## v1.2.3 — 2026-01-01\n- x", null)?.version === "1.2.3");
}

// ---------- formatChangelogLines（CLI 复用） ----------
{
  const notes = { version: "0.2.0", date: "2026-03-02", title: "t", items: ["一", "二", "三", "四"] };
  check("默认最多 3 条", formatChangelogLines(notes).length === 3);
  check("行内带项目符号前缀", formatChangelogLines(notes)[0] === "  · 一", formatChangelogLines(notes)[0]);
  check("maxItems 可调", formatChangelogLines(notes, { maxItems: 2 }).length === 2);
  check("没有 notes 时为空数组", formatChangelogLines(null).length === 0 && formatChangelogLines({ items: [] }).length === 0);
  const clipped = formatChangelogLines({ items: ["a🎉bc"] }, { maxChars: 3 })[0];
  check("截断不能留下半个 UTF-16 代理对", clipped === "  · a…");

  const longLine = formatChangelogLines({ items: ["很长".repeat(100)] }, { maxChars: 20 })[0];
  check("maxChars 只影响终端显示宽度（≤20 + 省略号）", longLine.length <= 24 && longLine.endsWith("…"), String(longLine.length));
}

// ---------- 与本仓真实文件对得上（package.json 的版本必须有段） ----------
{
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  const entries = parseChangelog(fs.readFileSync(path.join(REPO, "CHANGELOG.md"), "utf8"));
  const current = notesForVersion(entries, pkg.version);
  check(`CHANGELOG.md 有 package.json 的版本段（v${pkg.version}）`, Boolean(current), entries.map((e) => e.version).join(","));
  check(
    "CHANGELOG 当前段条目已清洗为纯文本（无 ** / 反引号 / markdown 链接）",
    Boolean(current?.items?.length) && current.items.every((t) => !/\*\*|`|\[[^\]]+\]\([^)]+\)/.test(t)),
    JSON.stringify(current?.items?.slice(0, 2)),
  );
  check("本版段有日期与 ≥3 条条目（否则等于没写）", Boolean(current?.date) && (current?.items.length ?? 0) >= 3, JSON.stringify({ date: current?.date, items: current?.items.length }));
  check("本仓所有段都解析出了版本号", entries.every((e) => normalizeVersion(e.version)), entries.map((e) => e.version).join(","));
}

console.log(failures === 0 ? "CHANGELOG: OK" : `CHANGELOG: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
