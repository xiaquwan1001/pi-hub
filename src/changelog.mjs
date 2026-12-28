// src/changelog.mjs —— 「这一版改了什么」的唯一解析层（纯函数，不做任何 IO）。
//
// 真源是本仓 `CHANGELOG.md`：`/v1/update` 的 `server.currentNotes` / `server.newer`、
// `pi-hub update --notes`、`pi-hub status` 的「本版更新」、网页更新横幅都读这一份解析结果。
// Android 的 GitHub release body 也走同一套解析（`releaseNotesFromBody`），
// 于是 CLI / 网页 / App 三处显示的是同一条目，不会各写一份「改了什么」。
//
// 约定（与本仓 CHANGELOG 的写法一一对应）：
//   `## vX.Y.Z — YYYY-MM-DD` 是一段；`## 未发布` 段**忽略**（那是下一步，不是用户拿到的改动）。
//   条目只取 `- ` 项目符号，续行并入同一条；markdown 强调/反引号/链接语法清洗成纯文本。

/** 单段最多几条（再多就不是「改了什么」，是整篇日志）。 */
export const MAX_ITEMS = 12;
/** 单条上限（字符）：CLI/横幅一行用，超了截断加省略号。 */
export const MAX_ITEM_CHARS = 300;
/** 段标题上限。 */
export const MAX_TITLE_CHARS = 200;

const HEADER_RE = /^##\s+(.+)$/;
/** `v0.13.0 — 2026-12-07` / `0.13.0 - 2026-12-07` / `v1.0.0-rc.1`；日期可缺。 */
const VERSION_HEAD_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s*[—–-]+\s*(\d{4}-\d{2}-\d{2}))?/;
const PLAIN_SEMVER_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** `v0.13.0` / `0.13.0` → `0.13.0`；不是 semver 返回 null。 */
export function normalizeVersion(value) {
  const match = PLAIN_SEMVER_RE.exec(String(value ?? "").trim());
  return match ? match[1] : null;
}

/**
 * 一行 markdown → 纯文本：图片取 alt、链接取文字、去掉反引号/粗体/斜体/删除线，空白压成一个空格。
 * 只处理「行内」语法（本文件不渲染 HTML，也不需要嵌套结构）。
 */
export function plainText(text) {
  return String(text ?? "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(text, max) {
  const value = String(text ?? "").trim();
  if (value.length <= max) return value;
  const prefix = value.slice(0, Math.max(0, max - 1)).replace(/[\uD800-\uDBFF]$/, "");
  return `${prefix}…`;
}

/** 段标题：第一个既不是项目符号也不是小标题的正文行（`**粗体组标题**` 就是它）。 */
function titleOf(lines) {
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^[-*+]\s/.test(line)) continue;
    if (/^#{1,6}\s/.test(line)) continue;
    const text = plainText(line);
    if (text) return clip(text, MAX_TITLE_CHARS);
  }
  return null;
}

/**
 * `- ` 项目符号（含缩进折行续行）→ 一条条纯文本。
 * 分组小标题（整行 `**…**`）、引用块、表格行既不是条目也不是续行。
 */
function bulletsOf(lines) {
  const out = [];
  let open = null;
  const close = () => {
    if (open !== null) out.push(open);
    open = null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      close();
      continue;
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      close();
      open = bullet[1];
      continue;
    }
    if (/^#{1,6}\s/.test(line) || /^[>|]/.test(line) || /^\*\*.+\*\*$/.test(line)) {
      close();
      continue;
    }
    if (open !== null) open = `${open} ${line}`;
  }
  close();
  return out;
}

function itemsOf(lines) {
  return bulletsOf(lines)
    .slice(0, MAX_ITEMS)
    .map((text) => clip(plainText(text), MAX_ITEM_CHARS))
    .filter(Boolean);
}

/**
 * CHANGELOG 原文 → `[{version, date, title, items}]`（保持文件顺序，新版本通常在前）。
 * 没有 `## vX.Y.Z` 头的文件返回 `[]`；`## 未发布` 段被跳过。
 */
export function parseChangelog(text) {
  const sections = [];
  let current = null;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const header = HEADER_RE.exec(raw.trim());
    if (header) {
      const match = VERSION_HEAD_RE.exec(header[1].trim());
      current = match ? { version: match[1], date: match[2] ?? null, lines: [] } : null;
      if (current) sections.push(current);
      continue;
    }
    if (current) current.lines.push(raw);
  }
  return sections.map((section) => ({
    version: section.version,
    date: section.date,
    title: titleOf(section.lines),
    items: itemsOf(section.lines),
  }));
}

/** 找到某一版的段（`current` 可带 v 前缀）；没有返回 null。 */
export function notesForVersion(entries, current) {
  const wanted = normalizeVersion(current);
  if (!wanted) return null;
  const hit = (entries ?? []).find((entry) => normalizeVersion(entry.version) === wanted);
  return hit ? { version: hit.version, date: hit.date ?? null, title: hit.title ?? null, items: [...(hit.items ?? [])] } : null;
}

/**
 * GitHub release `body` → 一段 notes（`{version, date, title, items}`）。
 * body 里带 `## vX.Y.Z` 头就按 CHANGELOG 解析；只是普通正文（`### What's Changed` 之类）
 * 就把整篇当一个段。空 body / 什么都没有 → null（契约里 null = 没取到）。
 */
export function releaseNotesFromBody(body, version) {
  const text = String(body ?? "").trim();
  if (!text) return null;
  const wanted = normalizeVersion(version);
  const lines = text.split(/\r?\n/);
  const entries = parseChangelog(text);
  // 有版本头就必须按版本匹配；不能把另一版的说明贴上当前版本号。
  if (entries.length) return wanted ? notesForVersion(entries, wanted) : entries[0];
  if (lines.some((line) => /^##\s+(?:未发布|unreleased)(?:\s|$)/i.test(line.trim()))) return null;
  const items = itemsOf(lines);
  const title = titleOf(lines);
  if (!items.length && !title) return null;
  return { version: wanted ?? null, date: null, title, items };
}

/**
 * notes → CLI 的条目行（`maxItems` 控制条数，默认 3 条）。
 * 只产出行本体，标题由调用方按场景写（status 说「本版更新」，启动提示说「有新版」）。
 * `maxChars > 0` 再按终端宽度截断：`status`/启动提示只求一眼扫过，完整清单交给 `pi-hub update --notes`。
 */
export function formatChangelogLines(notes, { maxItems = 3, indent = "  ", bullet = "·", maxChars = 0 } = {}) {
  const items = (notes?.items ?? []).slice(0, Math.max(0, Number(maxItems) || 0));
  const width = Math.max(0, Number(maxChars) || 0);
  return items.map((text) => `${indent}${bullet} ${width ? clip(text, width) : text}`);
}
