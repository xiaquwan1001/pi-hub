/**
 * 意图表共享解析器（platform-intent-r1）。
 *
 * 为什么单独成模块：A 级意图表（`.pi/plans/client-intent-r1/INTENT.md`）冻结不动、B 级意图表
 * （`.pi/plans/platform-intent-r1/INTENT-B.md`）另立文件但必须用同一套表结构/单元格语义。
 * 把解析与单元格判定放这里，后续 B 级门/第三端门直接复用，不在每个门里复制第二份口径
 * （「共享解析器，不共享同一张表」——用户 2026-12-18 裁定 1）。
 *
 * 本模块只做纯解析/纯文本判定，不读盘、不打印、不退出。零依赖。
 */

export const plain = (cell) => String(cell ?? "").replace(/[`*]/g, "").trim();
export const isTableLine = (line) => String(line).trim().startsWith("|");

export function splitRow(line) {
  let t = String(line).trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  return t.split("|").map((cell) => cell.trim());
}

export const isSeparatorRow = (cells) =>
  cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(String(cell).trim()));

/** A 级表（冻结）表头角色：按名字认列，不按位置。 */
export const A_TABLE_ROLES = [
  ["id", (name) => name === "id"],
  ["entry", (name) => name.includes("入口")],
  ["intent", (name) => name.includes("意图")],
  ["direction", (name) => name.includes("方向")],
  ["level", (name) => name.includes("层级")],
  ["slot", (name) => name.includes("槽位")],
  ["android", (name) => name === "android"],
  ["web", (name) => name === "web"],
];
export const A_REQUIRED_ROLES = ["id", "entry", "intent", "direction", "level", "slot", "android", "web"];

/** B 级表表头角色：必填字段见 DRAFT-DEFINITION §2.2 + 本机判据；`备注` 可选。 */
export const B_TABLE_ROLES = [
  ["id", (name) => name === "id"],
  ["name", (name) => name.includes("名称")],
  ["trigger", (name) => name.includes("触发")],
  ["pure", (name) => name.includes("纯函数") || (name.includes("可用性") && name.includes("落点"))],
  ["action", (name) => name.includes("动作")],
  ["observable", (name) => name.includes("可观测")],
  ["fixture", (name) => name.includes("夹具")],
  ["android", (name) => /^android/i.test(name)],
  ["web", (name) => /^web/i.test(name)],
  ["note", (name) => name.includes("备注")],
];
export const B_REQUIRED_ROLES = ["id", "name", "trigger", "pure", "action", "observable", "fixture", "android", "web"];

/**
 * 解析 Markdown 意图表（取第一个首格为 `id` 且下一行是分隔行的表）。
 * 返回 { rows, fails, headerLine, headerCells, bodyLines }；解析层硬错在 fails 里。
 */
export function parseIntentTable(md, { roles, requiredRoles, label = "意图表" }) {
  const lines = String(md).split("\n");
  const fails = [];
  const rows = [];
  let headerCells = null;
  let headerLine = -1;
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!isTableLine(lines[i])) continue;
    const cells = splitRow(lines[i]);
    if (plain(cells[0]).toLowerCase() !== "id") continue;
    if (!isSeparatorRow(splitRow(lines[i + 1]))) continue;
    headerCells = cells;
    headerLine = i;
    break;
  }
  if (!headerCells) {
    fails.push({ code: "parse", detail: `找不到${label}（表头第一格应为 \`id\`，下一行是 \`|---|\` 分隔行）` });
    return { rows, fails, headerLine, headerCells, bodyLines: lines };
  }
  const roleIndex = {};
  headerCells.forEach((raw, index) => {
    const name = plain(raw).toLowerCase();
    for (const [role, match] of roles) {
      if (match(name) && !(role in roleIndex)) roleIndex[role] = index;
    }
  });
  const missing = requiredRoles.filter((role) => !(role in roleIndex));
  if (missing.length) {
    fails.push({ code: "parse", detail: `${label}缺列：${missing.join(", ")}（表头=${headerCells.join(" | ")}）` });
    return { rows, fails, headerLine, headerCells, bodyLines: lines };
  }
  const tableLines = new Set([headerLine, headerLine + 1]);
  for (let i = headerLine + 2; i < lines.length && isTableLine(lines[i]); i += 1) {
    const cells = splitRow(lines[i]);
    tableLines.add(i);
    if (cells.length !== headerCells.length) {
      fails.push({ code: "parse", detail: `第 ${i + 1} 行单元格数 ${cells.length} ≠ 表头 ${headerCells.length}：${lines[i].trim()}` });
      continue;
    }
    const row = { lineNo: i + 1, raw: {} };
    for (const [role] of roles) {
      row[role] = role in roleIndex ? plain(cells[roleIndex[role]]) : "";
      // raw 保留反引号等 Markdown 装饰：纯函数名/落点解析需要反引号边界（plain 会把它们剥掉）。
      row.raw[role] = role in roleIndex ? cells[roleIndex[role]] : "";
    }
    for (const role of requiredRoles) {
      if (!row[role]) fails.push({ code: "parse", detail: `第 ${i + 1} 行（${row.id || "无 id"}）的 ${role} 列为空` });
    }
    rows.push(row);
  }
  const bodyLines = lines.filter((_, index) => !tableLines.has(index));
  return { rows, fails, headerLine, headerCells, bodyLines };
}

export const parseATable = (md) => parseIntentTable(md, {
  roles: A_TABLE_ROLES,
  requiredRoles: A_REQUIRED_ROLES,
  label: "A 级意图表（client-intent-r1/INTENT.md）",
});

export const parseBTable = (md) => parseIntentTable(md, {
  roles: B_TABLE_ROLES,
  requiredRoles: B_REQUIRED_ROLES,
  label: "B 级意图表（platform-intent-r1/INTENT-B.md）",
});

/**
 * 该端格子是否声明「有实现」（与 `check-ui-intents.mjs#declaresImpl` 同口径）：
 * 只有明确写「无 / 登记 / 未实现 / 暂不做」才算不做，模糊文案照旧要求实现。
 */
export function declaresImpl(cell) {
  const t = plain(cell);
  if (!t) return false;
  if (/登记|未实现|暂不做|不做/.test(t)) return false;
  if (/^无/.test(t)) return false;
  if (/^(—|-+)$/.test(t)) return false;
  return true;
}

/** 「不做」格（A15 管这个）：不做必须带原因 + 日期。 */
export const isNotDoCell = (cell) => plain(cell).length > 0 && !declaresImpl(cell);

/** 落点格里显式标了「未抽象/待抽」（B 级门以 --allow-unabstracted 诚实记账）。 */
export const isUnabstracted = (cell) => /未抽象|待抽/.test(plain(cell));

/** 提取纯函数/动作名：只认反引号里纯标识符（不含路径/冒号的）。

 * 表里路径也放反引号，但含 `/`、`.`、`:`，会被 `^[A-Za-z_][A-Za-z0-9_]*$` 过滤掉。
 */
export function backtickedIdentifiers(cell) {
  const out = [];
  for (const match of String(cell ?? "").matchAll(/`([^`]+)`/g)) {
    const token = match[1].trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) out.push(token);
  }
  return [...new Set(out)];
}

/** 从落点格里抽 `路径:行号` 引用（路径应为 suite 根相对路径，例如 pi-hub-web/state.js:678）。 */
export function parseLandingRefs(cell) {
  const refs = [];
  const text = String(cell ?? "");
  for (const match of text.matchAll(/([A-Za-z0-9_./-]+\.(?:kt|js|html|mjs)):(\d+)/g)) {
    refs.push({ file: match[1], line: Number(match[2]) });
  }
  return refs;
}

/** 提取 A 级表正文里显式声明的纯函数名（形如「纯函数 \`collapseRunVisibility\`」）。 */
export function extractATablePureNames(md) {
  const names = [];
  for (const match of String(md).matchAll(/纯函数\s*`([A-Za-z_][A-Za-z0-9_]*)`/g)) {
    names.push(match[1]);
  }
  return [...new Set(names)];
}

/** 冻结的 A 级表 id 集合（与 check-ui-intents.mjs:64 一致，只读用作 B 级前缀隔离断言）。 */
export const A_INTENT_IDS = ["I-1", "I-2", "I-3", "I-4", "I-5", "I-6"];

/** `intent:<id>` 标记的三种合法注释形态（与 INTENT.md §4 冻结口径一致）。 */
export const MARKER_FORM_PATTERNS = [
  /\/\/\s*intent:\s*([A-Za-z0-9_-]+)/g,
  /\/\*\s*intent:\s*([A-Za-z0-9_-]+)\s*\*\//g,
  /<!--\s*intent:\s*([A-Za-z0-9_-]+)\s*-->/g,
];

/** 扫文本里的 `intent:<id>` 注释标记（返回 [{ id, line }]）。 */
export function scanIntentMarkers(text) {
  const marks = [];
  const src = String(text ?? "");
  for (const pattern of MARKER_FORM_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of src.matchAll(pattern)) {
      const line = src.slice(0, match.index).split("\n").length;
      marks.push({ id: match[1], line });
    }
  }
  return marks;
}

/** 取文件文本中 `lineNo`（1-based）前后 `radius` 行的窗口文本。 */
export function windowAround(text, lineNo, radius = 25) {
  const lines = String(text ?? "").split("\n");
  const index = Math.max(0, Math.min(lines.length - 1, lineNo - 1));
  const from = Math.max(0, index - radius);
  const to = Math.min(lines.length, index + radius + 1);
  return lines.slice(from, to).join("\n");
}
