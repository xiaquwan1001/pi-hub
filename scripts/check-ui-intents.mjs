#!/usr/bin/env node
/**
 * 意图抽象门（client-intent-r1 L2）：把「控件替用户表达什么」从一处一议变成可机检的不变量。
 *
 * 为什么需要：真源 `docs/archive/client-intent-r1/INTENT.md` §1 是**意图词表**（每个替用户表达意图的控件
 * 一行），§2 是四条布局规则。写散文时没人能保证「表里说做了 ⇒ 代码里真有那颗控件」，
 * 也没人能保证「上意图不会又被贴到底部」（用户 2026-12-14 12:5x 报的 `↑ 最早` 贴左下就是）。这个脚本
 * 只做四件可机械判定的事，判断语义一律以真源为准，本文件不另立口径。
 *
 * 判据（逐条对应 PLAN §1 L2）：
 *   T1 **表解析**：§1 的意图表必须带 8 列（id / 入口 / 意图 / 方向 / 层级 / 槽位 / android / web）；
 *      判据只用其中 6 列（id / 方向 / 层级 / 槽位 / android / web），入口与意图是人读文案。
 *      单元格数必须与表头一致；id 必须匹配 `I-<n>` 且落在冻结集合 `I-1..I-6`（PLAN §2.1），不得重复。
 *   T2 **双向核对**（真源 ↔ 代码标记）：
 *       - 表里某端的格子声明「有实现」⇒ 该端代码里必须有 `intent:<id>` 标记；
 *       - 代码里有 `intent:<id>` 而表里没有这行 ⇒ FAIL（先写代码后补表 = 表失去真源地位）；
 *       - 格子写「无…（登记为不做）/ 未实现 / 暂不做」⇒ 该端不要求标记（INTENT.md §4 最后一行）；
 *       - 标记必须是注释形态（Kotlin 行注释 `// intent:I-1`、JS 块注释 `intent:I-1`、HTML 注释 `intent:I-1`）；
 *         出现非注释形态的 `intent:` ⇒ FAIL（INTENT.md §4 冻结了形态）。
 *   T3 **R1 方向一致**：方向列写「上行」的行，槽位 edge 必须是 `top`；「下行」必须 `bottom`；
 *      其余行（`无…` / `沿列表方向`）不做边约束。禁止「上意图贴底 / 下意图贴顶」。
 *   T4 **R2 槽位独占**：同一 `edge × align` 只允许**一个浮动控件**；两行都声明「浮动」且槽位规范化后相同 ⇒ FAIL。
 *      「整条（占位）」与「浮动」是两种形态：`非浮动` / `不浮动` 的字样不算浮动，整条可以同边上下排。
 *   T5 **R4 折叠回锚**：`I-3` / `I-5` 必须能在真源**正文**（表格之外）找到落点判据关键词（`补偿` / `回锚`）；
 *      只在表里出现、正文里没有任何落点说法 ⇒ FAIL（禁止「折完让列表／浏览器自己决定」）。
 *
 * 输出三态：0 = 全跑且 PASS / 1 = 有 FAIL / 77 = 有 SKIP（环境前提缺失，最常见是 `pi-hub-android`
 *   源码缺席 —— 本仓单 checkout 或 CI 里没有兄弟仓）。**SKIP 不是 PASS**（规则 30），gate 必须记灰。
 *   `2` = 用法错。
 *
 * `--selftest`：在 `mktemp -d` 的合成树（假 INTENT.md + 假源码）上跑 8 组坏样本 + 1 组好样本 —— 坏样本必红
 *   （表有码无 / 码有表无 / R1 反向 / R2 同槽两行 / 坏 id 格式 ×2 / I-5 缺落点判据 / I-5 槽位漂移）+ 1 组好样本必绿。
 *   每组断言**退出码**（同一个 `exitCodeOf`，不是复制的判断），坏样本还断言红在预期判据上，
 *   避免「红是红在别的地方」的假绿。
 *
 * 用法：node scripts/check-ui-intents.mjs [--root <suite 根>] [--selftest]
 *   `<suite 根>` 下需有 `docs/archive/client-intent-r1/INTENT.md`、`pi-hub/web/`、`pi-hub-android/app/…`。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HUB = path.resolve(path.dirname(SELF), "..");

/** 真源相对 suite 根的路径（INTENT.md §0：唯一真源，别再找第二份）。 */
const INTENT_REL = path.join("docs", "archive", "client-intent-r1", "INTENT.md");
/** android 端扫描面：只扫这个目录下的 `*.kt`（Ui.kt / DrawerRows.kt 等）。 */
const ANDROID_REL = path.join("pi-hub-android", "app", "src", "main", "java", "dev", "pi", "hub");
/** 表头角色（按名字认列，不按位置 —— 加一列人读文案不该让门哑掉）。 */
const HEADER_ROLES = [
  ["id", (n) => n === "id"],
  ["entry", (n) => n.includes("入口")],
  ["intent", (n) => n.includes("意图")],
  ["direction", (n) => n.includes("方向")],
  ["level", (n) => n.includes("层级")],
  ["slot", (n) => n.includes("槽位")],
  ["android", (n) => n === "android"],
  ["web", (n) => n === "web"],
];
/** 判据只用这 6 列（T1 的「6 列」）。 */
const JUDGEMENT_COLUMNS = ["id", "direction", "level", "slot", "android", "web"];
/** 冻结的 id 集合（PLAN §2.1：本批不得增删改义）。 */
const INTENT_IDS = ["I-1", "I-2", "I-3", "I-4", "I-5", "I-6"];
const ID_FORMAT = /^I-\d+$/;
/** PLAN §2.4 冻结的关键槽位（表可以被改，但不得改这三条）：`edge×align` 规范化值。 */
const FROZEN_SLOTS = {
  "I-1": "top×full",
  "I-2": "bottom×full",
  // mobile-ux-r1 F2：I-5 从 bottom×start 改到左缘垂直居中浮动 pill（槽位漂移仍必红）。
  "I-5": "left×center",
};
/** 必须自带落点判据的折叠意图（T5）。 */
const R4_IDS = ["I-3", "I-5"];
const R4_KEYWORDS = /补偿|回锚/;
/** 标记的三种合法注释形态（INTENT.md §4 冻结）。 */
const MARKER_FORMS = [
  /\/\/\s*intent:\s*([A-Za-z0-9_-]+)/g,
  /\/\*\s*intent:\s*([A-Za-z0-9_-]+)\s*\*\//g,
  /<!--\s*intent:\s*([A-Za-z0-9_-]+)\s*-->/g,
];

const plain = (cell) => String(cell ?? "").replace(/[`*]/g, "").trim();
const isTableLine = (line) => line.trim().startsWith("|");

// ---------- 真源解析 ----------

function splitRow(line) {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  return t.split("|").map((cell) => cell.trim());
}

const isSeparatorRow = (cells) => cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));

/**
 * 解析 INTENT.md §1 的意图表（纯函数思维：只读入参文本，不碰 fs）。
 * 返回 { rows, bodyLines, fails }：fails 是解析层的硬错（表头缺列 / 行单元格数不符），
 * 解析不成立时上层不再拿半张表去核对标记（否则「表解析坏」会被误报成「代码缺标记」）。
 */
export function parseIntentTable(md) {
  const lines = String(md).split("\n");
  const fails = [];
  const rows = [];
  let headerCells = null;
  let headerLine = -1;
  for (let i = 0; i < lines.length - 1; i++) {
    if (!isTableLine(lines[i])) continue;
    const cells = splitRow(lines[i]);
    if (plain(cells[0]).toLowerCase() !== "id") continue;
    if (!isSeparatorRow(splitRow(lines[i + 1]))) continue;
    headerCells = cells;
    headerLine = i;
    break;
  }
  if (!headerCells) {
    fails.push({ code: "parse", detail: "找不到意图表（表头第一格应为 `id`，下一行是 `|---|` 分隔行）" });
    return { rows, bodyLines: lines, fails, headerLine };
  }
  const roles = {};
  headerCells.forEach((raw, index) => {
    const name = plain(raw).toLowerCase();
    for (const [role, match] of HEADER_ROLES) {
      if (match(name) && !(role in roles)) roles[role] = index;
    }
  });
  const missing = HEADER_ROLES.map(([role]) => role).filter((role) => !(role in roles));
  if (missing.length) {
    fails.push({ code: "parse", detail: `意图表缺列：${missing.join(", ")}（表头=${headerCells.join(" | ")}）` });
    return { rows, bodyLines: lines, fails, headerLine };
  }
  const tableLines = new Set([headerLine, headerLine + 1]);
  for (let i = headerLine + 2; i < lines.length && isTableLine(lines[i]); i++) {
    const cells = splitRow(lines[i]);
    tableLines.add(i);
    if (cells.length !== headerCells.length) {
      fails.push({ code: "parse", detail: `第 ${i + 1} 行单元格数 ${cells.length} ≠ 表头 ${headerCells.length}：${lines[i].trim()}` });
      continue;
    }
    const cellOf = (role) => cells[roles[role]];
    const row = {
      lineNo: i + 1,
      id: plain(cellOf("id")),
      entry: plain(cellOf("entry")),
      intent: plain(cellOf("intent")),
      direction: plain(cellOf("direction")),
      level: plain(cellOf("level")),
      slot: plain(cellOf("slot")),
      android: plain(cellOf("android")),
      web: plain(cellOf("web")),
    };
    for (const role of JUDGEMENT_COLUMNS) {
      if (!row[role]) fails.push({ code: "parse", detail: `第 ${i + 1} 行（${row.id || "无 id"}）的 ${role} 列为空` });
    }
    rows.push(row);
  }
  const bodyLines = lines.filter((_, index) => !tableLines.has(index));
  return { rows, bodyLines, fails, headerLine };
}

/** 方向列 → "up" / "down" / null（`无…`、`沿列表方向` 这类不做边约束）。 */
export function directionOf(cell) {
  const t = plain(cell);
  const up = /上行/.test(t);
  const down = /下行/.test(t);
  if (up === down) return null;
  return up ? "up" : "down";
}

const EDGE_ALIASES = [
  [/\btop\b/, "top"],
  [/\bbottom\b/, "bottom"],
  [/\bleft\b/, "left"],
  [/\bright\b/, "right"],
  [/顶部/, "top"],
  [/底部/, "bottom"],
];

/** 槽位列 → edge（`top`/`bottom`/`left`/`right`）或 null。 */
export function edgeOf(slot) {
  const t = plain(slot).toLowerCase();
  for (const [re, edge] of EDGE_ALIASES) if (re.test(t)) return edge;
  return null;
}

/** 槽位列 → align（`start`/`center`/`end`）或整条占位 `full`，识别不出给 null。 */
export function alignOf(slot) {
  const t = plain(slot).toLowerCase();
  if (/\bstart\b/.test(t)) return "start";
  if (/\bcenter\b/.test(t)) return "center";
  if (/\bend\b/.test(t)) return "end";
  if (/整条|整行/.test(t)) return "full";
  return null;
}

/** 槽位列 → 是否浮动控件（`非浮动` / `不浮动` 是整条占位，不算浮动）。 */
export function isFloatingSlot(slot) {
  const t = plain(slot);
  if (/(非|不)浮动/.test(t)) return false;
  return /浮动/.test(t);
}

/**
 * 该端格子是否声明「有实现」（INTENT.md §4 末行：写「无…（登记为不做）」的不要求标记）。
 * 判据是保守的：只有明确写「无 / 登记 / 未实现 / 暂不做」才算免标记，模糊文案照旧要求标记 ——
 * 宁可让人去确认，也不让一行「也许做了」的格子悄悄免检。
 */
export function declaresImpl(cell) {
  const t = plain(cell);
  if (!t) return false;
  if (/登记|未实现|暂不做/.test(t)) return false;
  if (/^无/.test(t)) return false;
  if (/^(—|-+)$/.test(t)) return false;
  return true;
}

// ---------- 代码侧标记扫描 ----------

/**
 * 扫一个文件里的 `intent:<id>` 标记。返回 { marks: [{ id, file, line }], badForm: [行号] }：
 * badForm 是「出现了 `intent:` 但不在三种注释形态里」的行（如裸写 `intent:I-1`），
 * 形态在 INTENT.md §4 是冻结契约，裸写会让 `grep` 之外的读取方（人和工具）产生歧义。
 */
export function scanMarkers(file, text) {
  const marks = [];
  let formed = 0;
  const lines = String(text).split("\n");
  for (const re of MARKER_FORMS) {
    re.lastIndex = 0;
    for (const match of String(text).matchAll(re)) {
      const line = String(text).slice(0, match.index).split("\n").length;
      marks.push({ id: match[1], file, line });
      formed++;
    }
  }
  const badForm = [];
  const rawCount = (String(text).match(/intent:/g) ?? []).length;
  if (rawCount > formed) {
    lines.forEach((line, index) => {
      if (line.includes("intent:") && !MARKER_FORMS.some((re) => new RegExp(re.source).test(line))) {
        badForm.push(index + 1);
      }
    });
  }
  return { marks, badForm };
}

function listFiles(dir, exts) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && exts.some((ext) => entry.name.endsWith(ext)))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

// ---------- 四项判据 ----------

/**
 * 在 `<root>` 上跑全部判据。返回 { fails: [{code, detail}], skips: [text], info: [text] }。
 * 纯判定，不打印、不退出 —— `--selftest` 与命令行共用这一份逻辑（判定只有一份）。
 */
export function runCheck(root) {
  const fails = [];
  const skips = [];
  const info = [];
  const addFail = (code, detail) => fails.push({ code, detail });

  const intentPath = path.join(root, INTENT_REL);
  if (!fs.existsSync(intentPath)) {
    addFail("parse", `缺真源 ${intentPath}（用 --root 指向 suite 根）`);
    return { fails, skips, info, rows: [] };
  }
  const md = fs.readFileSync(intentPath, "utf8");
  const table = parseIntentTable(md);
  for (const failure of table.fails) addFail(failure.code, failure.detail);
  if (table.fails.length) return { fails, skips, info, rows: table.rows };
  const rows = table.rows;
  info.push(`表解析：${rows.length} 行，id=${rows.map((row) => row.id).join(",")}`);
  if (!rows.length) addFail("parse", "意图表没有任何数据行");

  // T1：id 形态与冻结集合。
  const seen = new Set();
  for (const row of rows) {
    if (!ID_FORMAT.test(row.id)) {
      addFail("id-format", `第 ${row.lineNo} 行 id=\`${row.id}\` 不是 \`I-<n>\` 形态（区分大小写，见 INTENT.md §1）`);
      continue;
    }
    if (!INTENT_IDS.includes(row.id)) {
      addFail("id-format", `第 ${row.lineNo} 行 id=${row.id} 不在冻结集合 ${INTENT_IDS.join("/")}（新增意图走下一批，PLAN §2.1）`);
    }
    if (seen.has(row.id)) addFail("id-format", `id=${row.id} 在表里出现了两次（第 ${row.lineNo} 行）`);
    seen.add(row.id);
  }

  // T3（R1）：方向 ↔ 槽位 edge 一致。
  const wantEdge = { up: "top", down: "bottom" };
  for (const row of rows) {
    const direction = directionOf(row.direction);
    if (!direction) continue;
    const edge = edgeOf(row.slot);
    if (!edge) {
      addFail("R1", `${row.id} 方向=${row.direction}，但槽位「${row.slot}」里认不出 edge（要 top/bottom）`);
      continue;
    }
    if (edge !== wantEdge[direction]) {
      addFail(
        "R1",
        `${row.id} 意图${direction === "up" ? "上行" : "下行"}，槽位 edge=${edge}（应 ${wantEdge[direction]}）：`
          + `「${row.slot}」违反 INTENT.md §2 R1（禁止上意图贴底 / 下意图贴顶）`,
      );
    }
  }

  // T4（R2）：同一浮动槽位不得两行。
  const floatingSlots = new Map();  for (const row of rows) {
    if (!isFloatingSlot(row.slot)) continue;
    const edge = edgeOf(row.slot);
    const align = alignOf(row.slot);
    if (!edge || !align) {
      addFail("R2", `${row.id} 声明浮动，但槽位「${row.slot}」里认不出 edge × align（R2 无法判定独占）`);
      continue;
    }
    const key = `${edge}×${align}`;
    if (floatingSlots.has(key)) {
      const first = floatingSlots.get(key);
      addFail("R2", `${row.id}（第 ${row.lineNo} 行）与 ${first.id}（第 ${first.lineNo} 行）都占浮动槽位 ${key}：同一槽位只允许一个浮动控件（R2）`);
    } else {
      floatingSlots.set(key, row);
    }
  }

  // T4b（冻结槽位锁，复核 P2-2）：`INTENT.md` 是「真源」不代表它可以随便改 —— PLAN §2.4 冻结了三条
  // 关键槽位；表里写反了（例如把 I-5 改成 top × start）会让「表 ↔ 代码」双向核对同时骗过自己
  // （代码标记只证明「这个东西存在」，不证明它该在哪）。冻结值只认 PLAN 原文。
  for (const [id, want] of Object.entries(FROZEN_SLOTS)) {
    const row = rows.find((r) => r.id === id);
    if (!row) continue; // 缺行由 T1/双向核对报
    const edge = edgeOf(row.slot);
    const align = alignOf(row.slot);
    const got = edge && align ? `${edge}×${align}` : "?×?";
    if (got !== want) {
      addFail(
        "slot-lock",
        `${id} 槽位「${row.slot}」规范化后是 ${got}，但冻结槽位为 ${want}（表漂移 = 两边一起骗，必须红）`,
      );
    }
  }

  // T5（R4）：折叠意图必须有落点判据关键词（只看正文，表格之外）。
  for (const id of R4_IDS) {
    const mentions = table.bodyLines.filter((line) => line.includes(id));
    if (!mentions.length) {
      addFail("R4", `${id} 只在表里出现，正文里没有落点判据（INTENT.md §2 R4 / §3：要写清收完停在哪儿）`);
      continue;
    }
    if (!R4_KEYWORDS.test(mentions.join("\n"))) {
      addFail("R4", `${id} 的正文里找不到落点判据关键词（补偿/回锚）：折叠后落点未定义（INTENT.md §2 R4）`);
    }
  }

  // T2：双向核对（表 ↔ 代码标记）。
  const sides = [
    { name: "android", dir: path.join(root, ANDROID_REL), exts: [".kt"] },
    { name: "web", dir: null, exts: [".js", ".html"] },
  ];
  const hubWeb = path.join(root, "pi-hub-web");
  const legacyHubWeb = path.join(root, "pi-hub", "web");
  const inRepoWeb = path.join(root, "pi-hub-server", "packages", "web");
  const singleRepoWeb = path.join(root, "packages", "web");
  const explicitWeb = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : null;
  // repo-slim-r1 G1：web 唯一位置 = 仓内 packages/web（env PI_HUB_WEB_REPO 可覆盖供自测/阴性验证）；
  // 并排旧仓 `pi-hub-web/` 只作历史套件/夹具兼容，且只对真实 suite 根（HUB 的上一级）启用 —— 临时夹具根
  // （--selftest）不得回落到真仓（夹具没写 app.js 时会扫到真仓 intent 标记而误报 code-extra）。
  const webCandidates = explicitWeb
    ? [explicitWeb]
    : root === path.resolve(HUB, "..")
      ? [inRepoWeb, singleRepoWeb, hubWeb, legacyHubWeb]
      : [inRepoWeb, singleRepoWeb, hubWeb, legacyHubWeb];
  sides[1].dir = webCandidates.find((dir) => fs.existsSync(path.join(dir, "app.js"))) ?? hubWeb;
  if (sides[1].dir !== hubWeb) info.push(`web 扫描面：${sides[1].dir}`);

  const marksBySide = new Map();
  for (const side of sides) {
    marksBySide.set(side.name, new Map());
    if (!fs.existsSync(side.dir)) {
      skips.push(`${side.name} 源码缺席（${side.dir}）：双向核对的这一端没跑，SKIP 不是 PASS`);
      continue;
    }
    const files = listFiles(side.dir, side.exts);
    if (!files.length) {
      skips.push(`${side.name} 扫描面为空（${side.dir} 下没有 ${side.exts.join("/")}）：没跑，SKIP 不是 PASS`);
      continue;
    }
    const sideMarks = marksBySide.get(side.name);
    for (const file of files) {
      const { marks, badForm } = scanMarkers(file, fs.readFileSync(file, "utf8"));
      for (const lineNo of badForm) {
        addFail("marker-form", `${path.relative(root, file).split(path.sep).join("/")}:${lineNo} 的 \`intent:\` 不是注释形态`
          + "（应为 // / /* */ / <!-- -->，INTENT.md §4）");
      }
      for (const mark of marks) {
        if (!ID_FORMAT.test(mark.id)) {
          addFail("marker-form", `${path.relative(root, file).split(path.sep).join("/")}:${mark.line} 标记 id=\`intent:${mark.id}\` 不是 I-<n> 形态`);
          continue;
        }
        if (!sideMarks.has(mark.id)) sideMarks.set(mark.id, []);
        sideMarks.get(mark.id).push(`${path.relative(root, file).split(path.sep).join("/")}:${mark.line}`);
      }
    }
    info.push(`${side.name}：${files.length} 个文件，标记 ${[...sideMarks.keys()].sort().join(",") || "（无）"}`);
  }

  const tableIds = new Set(rows.map((row) => row.id));
  for (const side of sides) {
    const sideMarks = marksBySide.get(side.name);
    for (const [id, where] of sideMarks) {
      if (!tableIds.has(id)) {
        addFail("code-extra", `${side.name} 有 intent:${id} 标记（${where.join(", ")}），但表里没有这一行：先加表行再写控件（真源唯一）`);
      }
    }
  }
  for (const side of sides) {
    if (!fs.existsSync(side.dir)) continue;
    const sideMarks = marksBySide.get(side.name);
    for (const row of rows) {
      if (!declaresImpl(row[side.name])) continue;
      if (sideMarks.has(row.id)) continue;
      addFail(
        "table-missing-code",
        `${row.id} 的 ${side.name} 列声明有实现（「${row[side.name]}」），但 ${side.name} 代码里没有 intent:${row.id} 标记`,
      );
    }
  }

  return { fails, skips, info, rows };
}

/** 结果 → 退出码。三态只有这一处判定（命令行与 selftest 共用）。 */
export function exitCodeOf(result) {
  if (result.fails.length) return 1;
  if (result.skips.length) return 77;
  return 0;
}

// ---------- 合成树 selftest ----------

const FIXTURE_HEADER = [
  "| id | 入口 / 控件 | 用户意图 | 内容方向 | 层级 | 槽位（edge × align） | android | web |",
  "|---|---|---|---|---|---|---|---|",
];

/** 夹具行：`cells` 按表头顺序给 8 个格子（selftest 只改要出问题的那一格）。 */
function fixtureRow([id, entry, intent, direction, level, slot, android, web]) {
  return `| \`${id}\` | ${entry} | ${intent} | ${direction} | ${level} | ${slot} | ${android} | ${web} |`;
}

/**
 * 造一份假真源。`overrides` 只覆盖要验证的那一格；正文里的落点判据可按样本裁掉，
 * 这样「坏」只有一个来源 —— 否则样本红了也说不清红在哪条判据上。
 */
function fixtureMd({ rows, landingLines }) {
  const landing = landingLines ?? [
    "- `I-3`（单组折叠）已有补偿通道（`toggleGroup` 的 growth 补偿）。",
    "- `I-5`（整轮折叠）用边界回锚（`collapseRunLanding`）停在轮的顶或底。",
  ];
  return [
    "# 假真源（check-ui-intents --selftest 夹具，不是产品文档）",
    "",
    "## 1. 意图词表",
    "",
    ...FIXTURE_HEADER,
    ...rows.map(fixtureRow),
    "",
    "## 2. 四条布局规则",
    "",
    "1. **R1 方向一致**：意图向上的控件锚顶部，意图向下的锚底部。",
    "2. **R2 锚点独占**：同一浮动槽位只允许一个控件。",
    "3. **R3 层级分离**：view 级不得压住内容。",
    "4. **R4 折叠必须回锚**：大幅改变高度的折叠必须定义落点判据。",
    "",
    "## 3. 落点",
    "",
    ...landing,
    "",
  ].join("\n");
}

const BASE_ROWS = [
  ["I-1", "`↑ 最早`", "「我要读更早的内容」", "上行", "view（跳转）", "`top` × 整条（非浮动、占位）", "`Ui.kt#MessageList`", "`index.html#jump-oldest-row`"],
  ["I-3", "组头 / 组尾收起", "「这段过程收起来」", "无（消息级）", "content", "组内（组头 + 组尾，不浮动）", "`Ui.kt#ProcessItem`", "`web/process-group.js`"],
  ["I-5", "「收起本轮」", "「收起这一轮」", "无", "view（跳转+折叠）", "`left` × `center`（浮动 pill，独占）", "`Ui.kt#MessageList`", "无（暂不做）"],
];

const BASE_ANDROID = {
  "Ui.kt": "// intent:I-1\n@Composable fun A() {}\n// intent:I-3\n@Composable fun B() {}\n// intent:I-5\n@Composable fun C() {}\n",
};
const BASE_WEB = {
  "index.html": "<!-- intent:I-1 -->\n<button id=\"btn-jump-oldest\"></button>\n",
  "process-group.js": "/* intent:I-3 */\nexport function processGroup() {}\n",
};

const withRow = (row) => [...BASE_ROWS.map((cells) => [...cells]), row];

function writeFixture(root, { md, android, web }) {
  fs.mkdirSync(path.join(root, path.dirname(INTENT_REL)), { recursive: true });
  fs.writeFileSync(path.join(root, INTENT_REL), md);
  if (android) {
    const dir = path.join(root, ANDROID_REL);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(android)) fs.writeFileSync(path.join(dir, name), text);
  }
  if (web) {
    const dir = path.join(root, "pi-hub-web");
    fs.mkdirSync(dir, { recursive: true });
    // 入口占位：runCheck 以 app.js 存在认定扫描面（否则回落到兄弟仓/默认路径）。
    fs.writeFileSync(path.join(dir, "app.js"), "// selftest fixture entry\n");
    for (const [name, text] of Object.entries(web)) fs.writeFileSync(path.join(dir, name), text);
  }
}

/** 8 组样本：7 组坏样本必红（各自红在预期判据上）+ 1 组好样本必绿。 */
export function selftestCases() {
  const androidNoI5 = { ...BASE_ANDROID, "Ui.kt": BASE_ANDROID["Ui.kt"].replace("// intent:I-5\n", "") };
  return [
    {
      name: "good",
      why: "表与代码一致、R1/R2/R4 全满足 ⇒ 必绿",
      md: fixtureMd({ rows: BASE_ROWS }),
      android: BASE_ANDROID,
      web: BASE_WEB,
      expectRc: 0,
      expectCode: null,
    },
    {
      name: "table-declares-code-missing",
      why: "表说 android 有 I-5，代码里没有标记 ⇒ 必红",
      md: fixtureMd({ rows: BASE_ROWS }),
      android: androidNoI5,
      web: BASE_WEB,
      expectRc: 1,
      expectCode: "table-missing-code",
    },
    {
      name: "code-extra-not-in-table",
      why: "代码里 intent:I-9 不在表 ⇒ 必红",
      md: fixtureMd({ rows: BASE_ROWS }),
      android: { ...BASE_ANDROID, "Ui.kt": `${BASE_ANDROID["Ui.kt"]}// intent:I-9\n@Composable fun D() {}\n` },
      web: BASE_WEB,
      expectRc: 1,
      expectCode: "code-extra",
    },
    {
      name: "R1-reversed",
      why: "I-1 意图上行但槽位写 bottom ⇒ R1 必红",
      md: fixtureMd({
        rows: BASE_ROWS.map((cells) => (cells[0] === "I-1" ? [...cells.slice(0, 5), "`bottom` × 整条（非浮动、占位）", ...cells.slice(6)] : cells)),
      }),
      android: BASE_ANDROID,
      web: BASE_WEB,
      expectRc: 1,
      expectCode: "R1",
    },
    {
      name: "R2-two-floating-same-slot",
      why: "I-5 与新增 I-6 都是 left × center 浮动 ⇒ R2 必红",
      md: fixtureMd({
        rows: withRow(["I-6", "抽屉列表尾", "「继续往下看」", "无", "view", "`left` × `center`（浮动 pill）", "无（登记为不做）", "无（登记为不做）"]),
      }),
      android: BASE_ANDROID,
      web: BASE_WEB,
      expectRc: 1,
      expectCode: "R2",
    },
    {
      name: "id-format-out-of-range",
      why: "表里出现 I-7（冻结集合外）⇒ 必红",
      md: fixtureMd({ rows: withRow(["I-7", "某控件", "「某意图」", "无", "view", "组内（不浮动）", "无（登记为不做）", "无（登记为不做）"]) }),
      android: BASE_ANDROID,
      web: BASE_WEB,
      expectRc: 1,
      expectCode: "id-format",
    },
    {
      name: "id-format-lowercase",
      why: "表里出现 i-1（小写）⇒ 必红",
      md: fixtureMd({ rows: withRow(["i-1", "某控件", "「某意图」", "无", "view", "组内（不浮动）", "无（登记为不做）", "无（登记为不做）"]) }),
      android: BASE_ANDROID,
      web: BASE_WEB,
      expectRc: 1,
      expectCode: "id-format",
    },
    {
      name: "slot-lock-drift",
      why: "I-5 槽位漂回旧值 bottom × start ⇒ 冻结槽位锁必红（mobile-ux-r1 F2）",
      md: fixtureMd({
        rows: BASE_ROWS.map((cells) => (cells[0] === "I-5" ? [...cells.slice(0, 5), "`bottom` × `start`（浮动 pill，独占）", ...cells.slice(6)] : cells)),
      }),
      android: BASE_ANDROID,
      web: BASE_WEB,
      expectRc: 1,
      expectCode: "slot-lock",
    },
    {
      name: "R4-missing-landing",
      why: "I-5 正文里没有补偿/回锚 ⇒ R4 必红",
      md: fixtureMd({
        rows: BASE_ROWS,
        landingLines: ["- `I-3`（单组折叠）已有补偿通道（`toggleGroup` 的 growth 补偿）。", "- `I-5`（整轮折叠）由 §3 定义动作三步。"],
      }),
      android: BASE_ANDROID,
      web: BASE_WEB,
      expectRc: 1,
      expectCode: "R4",
    },
  ];
}

export function selftest() {
  const tmpBase = process.env.TMPDIR || "/tmp";
  const tmp = fs.mkdtempSync(path.join(tmpBase, "pi-hub-intents-"));
  let bad = 0;
  try {
    for (const testCase of selftestCases()) {
      const root = path.join(tmp, testCase.name);
      writeFixture(root, testCase);
      const result = runCheck(root);
      const rc = exitCodeOf(result);
      const hitCodes = result.fails.map((failure) => failure.code);
      const rcOk = rc === testCase.expectRc;
      const codeOk = testCase.expectCode ? hitCodes.includes(testCase.expectCode) : hitCodes.length === 0;
      const ok = rcOk && codeOk;
      if (!ok) bad++;
      console.log(
        `[selftest] ${ok ? "PASS" : "FAIL"} ${testCase.name}：rc=${rc}（期望 ${testCase.expectRc}）`
          + `${testCase.expectCode ? `，期望红在 ${testCase.expectCode}` : ""}，实际 ${hitCodes.join(",") || "无"}`
          + ` —— ${testCase.why}`,
      );
      if (!ok) {
        for (const failure of result.fails) console.log(`[selftest]   红：${failure.code}: ${failure.detail}`);
        for (const skip of result.skips) console.log(`[selftest]   灰：${skip}`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (bad > 0) {
    console.log(`[selftest] FAIL（${bad} 组样本没落在预期退出码）`);
    return false;
  }
  const cases = selftestCases();
  const badCount = cases.filter((testCase) => testCase.expectRc !== 0).length;
  console.log(
    `[selftest] PASS（${cases.length} 组样本全部落在预期退出码：${badCount} 组坏样本红、${cases.length - badCount} 组好样本绿）`,
  );
  return true;
}

// ---------- 命令行 ----------

function main(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log("用法：node scripts/check-ui-intents.mjs [--root <suite 根>] [--selftest]");
    return 0;
  }
  const rootIndex = argv.indexOf("--root");
  if (rootIndex >= 0 && !argv[rootIndex + 1]) {
    console.error("[intent] 用法错：--root 需要目录参数");
    return 2;
  }
  const unknown = argv.filter((arg, index) => arg.startsWith("--") && !["--root", "--selftest"].includes(arg) && index !== rootIndex + 1);
  if (unknown.length) {
    console.error(`[intent] 用法错：无法识别的参数 ${unknown.join(" ")}`);
    return 2;
  }
  if (argv.includes("--selftest")) return selftest() ? 0 : 1;

  const root = path.resolve(rootIndex >= 0 ? argv[rootIndex + 1] : path.resolve(HUB, ".."));
  const result = runCheck(root);
  for (const line of result.info) console.log(`[intent] INFO ${line}`);
  for (const skip of result.skips) console.log(`[intent] SKIP ${skip}`);
  for (const failure of result.fails) console.log(`[intent] FAIL ${failure.code}: ${failure.detail}`);
  const rc = exitCodeOf(result);
  const verdict = rc === 0 ? "PASS" : rc === 77 ? "SKIP（未全跑：SKIP 不是 PASS）" : "FAIL";
  console.log(`[intent] ${verdict} root=${root} 表行=${result.rows.length} FAIL=${result.fails.length} SKIP=${result.skips.length}`);
  return rc;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  process.exit(main(process.argv.slice(2)));
}
