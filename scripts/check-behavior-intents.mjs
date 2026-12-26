#!/usr/bin/env node
/**
 * B 级行为意图门（platform-intent-r1）：A11 / A12 / A14 / A15。
 *
 * 为什么需要：A 级意图门（check-ui-intents.mjs）冻结管 `I-1..I-6` 的「控件在哪、方向/槽位对不对」，
 * 不管「交互面有没有把判据抽成纯函数、标记旁有没有真的接线、渲染层有没有复制同名公式、不做格是否
 * 登记了原因+日期」。本门读另立的 B 级表 `docs/archive/platform-intent-r1/INTENT-B.md`（共享解析器
 * `scripts/lib/intent-table.mjs`，不与 A 共用同一张表），把防吹牛守则 G1/G2/G4/G5 落成可机检判据。
 *
 * 判据（对应 DRAFT-ACCEPTANCE A11/A12/A14/A15）：
 *   A11 **标记/落点窗口接线 + 定义侧硬化**：B 行每端落点 `path:行号` 的 ±25 行窗口内必须出现该行声明的
 *       纯函数/动作调用，且**按 (落点, 侧, 函数名) 逐函数断言**：一行声明多个函数时，每个函数都必须
 *       在该侧某个落点窗口内出现调用（同窗保留别的声明函数但删掉本个调用 ⇒ 必红，P2-2/N13）；
 *       源码里出现 `intent:B-<n>` 标记时同样断言其窗口出现该端声明调用（防只插标记不接线）。
 *       **声明以 INTENT-B 纯函数格为真源**：格内反引号函数名后紧跟的括号注解（`（web …）`/`（android …）`）
 *       给出该函数所属端，每个声明函数都必须在该端源码里找到真实定义（剥注释后 `.kt` 的 `fun <name>(` /
 *       `.js` 的 `function <name>(`），定义被删或只留在注释里 ⇒ `A11-no-definition` 必红（不再像旧版从
 *       源码反扫定义集，删了定义就静默从声明集消失）；无括号注解的旧行按「哪端有定义归哪端」，两端都
 *       找不到同样 `A11-no-definition` 必红。括号注解内的反引号词（如 B-8 的输出枚举值 `search`/`null`）
 *       不是函数声明。
 *   A12 **交互入口白名单基线棘轮（只减不增）**：统计 A/B 表 id 数与两端交互入口锚点数，与冻结基线
 *       `A12_ENTRY_BASELINE`（android=289 / web=306 / 表内 id=44=6 A + 38 B；2026-12-22 client-pi-config-r1 复审：
 *       android 286→289 / web 293→306 / 表内 id 43→44（B-38 入表），逐项见 A12-BASELINE.md §6）
 *       逐项比对：任一指标 > 基线 ⇒ `A12-ratchet` 必红；等于或低于基线 ⇒ PASS 并打印 `A12 ratchet 棘轮` 判据行。
 *   A14 **渲染层禁同名定义**：渲染层文件（web 24 个含 `(document|window).` 的 JS + android 12 个含
 *       `import androidx.compose` 的 KT）不得定义与 A/B 表声明同名的 `fun`/`function`（只调用不红）。
 *       2026-12-18 实测存量 6 条（drawer.js#groupIndicator、state.js#dequeuePlan、Attachments.kt#
 *       attachmentTapAction/pendingAttachmentTap/messageAttachmentTap、Ui.kt#workspaceHeaderIndicator）
 *       已由 PLAN-IMPL4 EXTRACT lane 全部抽到 L1 纯模块（web `model-indicator.js`/`model-queue.js`、
 *       android `AttachmentIntent.kt`/`WorkspaceHeader.kt`），`A14_LEGACY_BASELINE` 清空为 0 条；
 *       PLAN-IMPL2 ABS lane 抽离的 4 个纯函数（`model-attachments.js`/`model-hotkeys.js`、
 *       `Selection.kt`/`MenuPlacement.kt`）也一直落在非渲染层。新增同名定义即红（只减不增）。
 *   A15 **「不做」格**：A/B 表的「不做」格必须带原因 + `YYYY-MM-DD` 日期，且该端源码扫到 `intent:<id>`
 *       标记即红。A 级旧表只读不改（冻结），只校验不做格与「表内不得出现 B- 行」。
 *   A16 **斜杠语义静态防回归（client-audit P0-2）**：android 必须消费 `/v1/commands` 的 `subcommands`
 *       （`Api.kt` 解析 + `NativeSlash.kt` 消费）且输入栏补全落点存在（`Ui.kt` 调
 *       `slashCompletionAt`/`slashArgumentCandidates`/`slashCandidates`）；web canonical 侧
 *       `model-update.js` 认 extension、`composer.js` 接子命令候选。缺任一项 ⇒ `A16-slash-parity` 必红；
 *       `--selftest` 用删除 `subcommands` / 删补全落点 / 删 web extension 分支三组阴控证明会红。
 *   A18 **子代理 steer/switch 语义静态防回归（client-audit P1-2/P1-3）**：两端纯函数落点存在
 *       （web `model-subagent.js` + `subagent.js` re-export；android `SubagentRuns.kt`）、reason 词表同词
 *       （server_no_steer/not_steerable/unknown_run/invalid_session/empty_text + switch 4 因）且旧词
 *       `bad_run_id`/`bad_session_id` 不得回归、回执成功判据只认 202（禁 `200..299`）、steerPlan 判定
 *       顺序一致（能力位→steerable→runId→session→text）；`--selftest` 四组阴控证明会红。
 *
 * 未抽象：B 表某端落点标「未抽象/待抽」默认**判红**（不假绿，门打印 `ACCOUNT` 行记账，但无豁免开关）。
 *   2026-12-18 PLAN-IMPL2 ABS lane 已把原 4 处（B-5 web、B-6 android、B-7 android、B-8 web）抽成
 *   命名纯函数并接线 ⇒ 表内已无该标记、默认运行 `ACCOUNT=0`；`--allow-unabstracted` 开关已删除
 *   （wave2 从 gate.sh/ci.yml 摘除后，P2-8 从脚本本体删除；再出现未抽象标记仍默认必红）。
 *
 * 退出码：0 = 全跑且 PASS ／ 1 = 有 FAIL ／ 77 = 环境前提缺失（android/web 源码/表缺席 → SKIP 不是 PASS）／
 *   2 = 用法错。
 *
 * `--selftest`：`mktemp -d` 合成树上跑坏样本（A11 少调用 / A11 同窗留另一声明函数但删本个调用 /
 *   A11 声明函数定义被删 / 定义被改成注释 / A14 渲染层同名定义 / A15 不做格缺原因日期 / A15 不做端出现标记 /
 *   未抽象标记）+ 好样本（干净样本 + 同窗多个声明函数均接线 + 注释里的伪 fun/function 定义不误判 +
 *   带端注解的声明两侧定义齐全）。
 *
 * 用法：node scripts/check-behavior-intents.mjs [--root <suite 根>] [--selftest]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  A_INTENT_IDS,
  backtickedIdentifiers,
  declaresImpl,
  extractATablePureNames,
  isNotDoCell,
  isUnabstracted,
  parseATable,
  parseBTable,
  parseLandingRefs,
  plain,
  scanIntentMarkers,
  windowAround,
} from "./lib/intent-table.mjs";

const SELF = fileURLToPath(import.meta.url);
const HUB = path.resolve(path.dirname(SELF), "..");

const A_REL = path.join("docs", "archive", "client-intent-r1", "INTENT.md");
const B_REL = path.join("docs", "archive", "platform-intent-r1", "INTENT-B.md");
const ANDROID_REL = path.join("pi-hub-android", "app", "src", "main", "java", "dev", "pi", "hub");
const WEB_REL = "pi-hub-web";

/**
 * web 源码目录（repo-slim-r1 G1）：`PI_HUB_WEB_REPO` 显式覆盖 > 仓内
 * `<root>/pi-hub-server/packages/web` > 单仓 `<root>/packages/web` > 旧并排 `<root>/pi-hub-web`（自测夹具/历史套件）。
 * 意图表落点仍用逻辑前缀 `pi-hub-web/...`（suite 相对历史路径），由 [resolveRooted] 映射到真实 web 目录。
 */
function resolveWebDir(root) {
  if (process.env.PI_HUB_WEB_REPO) return path.resolve(process.env.PI_HUB_WEB_REPO);
  const candidates = [path.join(root, "pi-hub-server", "packages", "web"), path.join(root, "packages", "web")];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
  }
  // 真 suite 根禁用 legacy 回落（只读归档兄弟仓不得冒充仓内 web）：返回仓内预期路径 ⇒ 该端诚实 SKIP(77)。
  if (path.resolve(root) === path.resolve(HUB, "..")) return candidates[0];
  return path.join(root, WEB_REL);
}

/** root 相对路径解析：逻辑 web 前缀 `pi-hub-web/…` 映射到 [resolveWebDir]，其余按 root 拼接。 */
function resolveRooted(root, rel) {
  const norm = String(rel).split(path.sep).join("/");
  if (norm === WEB_REL || norm.startsWith(`${WEB_REL}/`)) {
    const rest = norm.slice(WEB_REL.length).replace(/^\/+/, "");
    return rest ? path.join(resolveWebDir(root), rest) : resolveWebDir(root);
  }
  return path.join(root, rel);
}

/**
 * A14 存量基线（2026-12-18 实测；只减不增，新增同名定义即红）。
 * PLAN-IMPL4 EXTRACT lane（2026-12-18）把原 6 条全部抽到 L1 纯模块后清空：再出现任何渲染层同名定义
 * 都由 A14-render-defines-pure 直接判红，没有存量豁免。
 */
export const A14_LEGACY_BASELINE = [];

/**
 * A20 同名成对纯函数覆盖率冻结基线（client-audit 2026-12-24 01 §0：41/137 = 29.9%；
 * P1-4 批量晋升 pins/workspace-groups/queue-ops/entries-delete/history-paging/locale-format/search-path 后实测
 * 108/158 = 68.4%）。只升不降：新加同名成对函数却不补夹具/INTENT-B 登记 ⇒ 比例下降 ⇒ `A20-coverage-ratchet` 必红。
 * 口径：web `pi-hub-web/*.js` 顶层 `export function` × android `dev/pi/hub/*.kt` 顶层 `fun`（含 internal/泛型），
 * 大小写不敏感配对；「已覆盖」= 被 `web-parity-fixtures.mjs` import（跨端夹具）或在 `INTENT-B.md` 被反引号登记。
 */
export const INTENT_COVERAGE_BASELINE = {
  covered: 108,
  total: 158,
};

const escapeRe = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const relOf = (root, file) => path.relative(root, file).split(path.sep).join("/");

/**
 * 剥掉行/块注释与字符串字面量内容（保留换行，行号不漂移），只用于识别 `fun`/`function` 定义。
 * 为什么：注释里的 `fun foo(` / `function foo(` 不是定义；按原始文本扫会把只在另一端定义的
 * 函数误归到这一侧（A11 假红）或把注释文字当成渲染层同名定义（A14 假红，P2-N4）。
 * 逐字符扫描，跳过单/双引号串、模板串与 Kotlin 三引号串，避免把字符串里的 `//`、`/*` 当注释。
 */
function stripComments(text) {
  const src = String(text ?? "");
  const out = [];
  const blank = (ch) => out.push(ch === "\n" ? "\n" : " ");
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") { blank(src[i]); i += 1; }
      continue;
    }
    if (ch === "/" && next === "*") {
      blank(src[i]); blank(src[i + 1]); i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { blank(src[i]); i += 1; }
      if (i < src.length) { blank(src[i]); blank(src[i + 1]); i += 2; }
      continue;
    }
    if (ch === '"' && next === '"' && src[i + 2] === '"') {
      blank(src[i]); blank(src[i + 1]); blank(src[i + 2]); i += 3;
      while (i < src.length && !(src[i] === '"' && src[i + 1] === '"' && src[i + 2] === '"')) {
        if (src[i] === "\\" && i + 1 < src.length) { blank(src[i]); blank(src[i + 1]); i += 2; continue; }
        blank(src[i]); i += 1;
      }
      if (i < src.length) { blank(src[i]); blank(src[i + 1]); blank(src[i + 2]); i += 3; }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      blank(ch); i += 1;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === "\\" && i + 1 < src.length) { blank(src[i]); blank(src[i + 1]); i += 2; continue; }
        if (src[i] === "\n" && quote !== "`") break;
        blank(src[i]); i += 1;
      }
      if (i < src.length && src[i] === quote) { blank(src[i]); i += 1; }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}
/** 取单元格原始 Markdown（保留反引号；plain 版会把反引号剥掉导致函数名提取为空）。 */
const rawCell = (row, role) => row.raw?.[role] ?? row[role];

/** 取紧跟在（已闭合）反引号后面的括号注解原文；没有括号注解返回 null。 */
function annotationAfter(rest) {
  const openMatch = /^\s*([（(])/.exec(rest);
  if (!openMatch) return null;
  const open = openMatch[1];
  const close = open === "（" ? "）" : ")";
  let depth = 0;
  let i = openMatch[0].length - 1;
  const start = i + 1;
  while (i < rest.length) {
    const ch = rest[i];
    if (ch === "`") {
      const end = rest.indexOf("`", i + 1);
      if (end < 0) return null;
      i = end + 1;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return rest.slice(start, i);
    }
    i += 1;
  }
  return null;
}

/**
 * 解析纯函数格里的函数声明（真源 = INTENT-B 表）。
 * 只认括号深度 0 的反引号纯标识符：紧跟的括号注解里出现 web / android 即归该端（可多端，如 B-4/B-5 的同一函数两端同源）；
 * 括号注解内部的词（如 B-8 的输出枚举值 `search`/`null`）不算函数声明；无括号注解的旧行 sides 为空，由定义反扫归类。
 */
export function parseDeclaredFunctions(pureCell) {
  const cell = String(pureCell ?? "");
  const raw = [];
  let depth = 0;
  let i = 0;
  while (i < cell.length) {
    const ch = cell[i];
    if (ch === "`") {
      const end = cell.indexOf("`", i + 1);
      if (end < 0) break;
      const token = cell.slice(i + 1, end).trim();
      if (depth === 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) {
        const annotation = annotationAfter(cell.slice(end + 1));
        const sides = [];
        if (annotation) {
          if (/\bandroid\b/i.test(annotation)) sides.push("android");
          if (/\bweb\b/i.test(annotation)) sides.push("web");
        }
        raw.push({ name: token, sides });
      }
      i = end + 1;
      continue;
    }
    if (ch === "（" || ch === "(") depth += 1;
    else if (ch === "）" || ch === ")") depth = Math.max(0, depth - 1);
    i += 1;
  }
  const byName = new Map();
  for (const item of raw) {
    const prev = byName.get(item.name);
    if (!prev) byName.set(item.name, { name: item.name, sides: [...item.sides] });
    else for (const side of item.sides) if (!prev.sides.includes(side)) prev.sides.push(side);
  }
  return [...byName.values()];
}

function listFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && exts.some((ext) => entry.name.endsWith(ext)))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

/** A15：不做格必须带原因 + 日期；该端源码出现对应标记即红。 */
function checkNotDo(tableName, row, side, markersBySide, addFail) {
  const cell = rawCell(row, side);
  if (!isNotDoCell(cell)) return;
  const t = plain(cell);
  const hasDate = /20\d\d-\d\d-\d\d/.test(t);
  const reason = t
    .replace(/20\d\d-\d\d-\d\d/g, "")
    .replace(/不做|登记为不做|未实现|暂不做|无（|无\(|）|\)|（|\(|：|:|，|,|；|;|。|·|—/g, "")
    .replace(/\s+/g, "");
  if (!hasDate || reason.length < 4) {
    addFail("A15-notdo-missing", `${tableName} ${row.id} 的 ${side} 格登记不做但缺${!hasDate ? "日期（YYYY-MM-DD）" : "原因"}：「${t}」`);
  }
  if (markersBySide[side].some((mark) => mark.id === row.id)) {
    addFail("A15-marker", `${tableName} ${row.id} 的 ${side} 格登记不做，但 ${side} 源码出现 intent:${row.id} 标记`);
  }
}

/**
 * A12 交互入口白名单冻结基线（2026-12-18 实测；只减不增，超基线即 `A12-ratchet` 必红）。
 * 口径与明细见 `docs/archive/platform-intent-r1/A12-BASELINE.md`。
 */
export const A12_ENTRY_BASELINE = {
  // 2026-12-20 dual-client-align-r2 阶段 2 + user-todo-20261220-r2 收口复审：256 → 263（+7：B-10/14/15/16/18/19/20/22/
  // 23/B-27 回滚/B-30 复制/B-34 QuickKey 40dp 等真实交互接线，逐项见 A12-BASELINE.md §6）。
  // 2026-12-21 rewind-any-point-r1（N6）复审：263 → 269（+6：RewindPickerDialog 关闭/旧支开关/点行/确认/取消 +
  // RewindPointRow .clickable 等真实交互入口；明细见 A12-BASELINE.md §6）。
  // 2026-12-21 user-todo-20261221-r3 spec-sync 复审：269 → 277（+8 净额：Ui.kt 158→171 +13，本轮 usage-scroll /
  // rewind-entry / attach-multi 真实交互入口（过程块/工具/工具结果/系统通知 combinedClickable 长按 + RewindHereMenu 等）；
  // SelectableText.kt 5→0 −5（提交 5db34c2 改原生分段 Dialog，Compose onClick 锚点消失）；明细见 A12-BASELINE.md §6）。
  // 2026-12-21 user-todo-20261221-r4 复审：277 → 279（+2：Settings.kt 74→75 关于页服务端更新内容可展开 NavRow onClick；
  // Ui.kt 171→172 ServerUpdateNoticeDialog 成功弹窗 gotIt TextButton onClick；web 259 不变；明细见 A12-BASELINE.md §6）。
  // 2026-12-22 client-pi-config-r1（B-38 原生 pi 网关 URL/key 配置面板）：android 286→289（PiConfigPanel.kt 3 个 Compose onClick：
  // 刷新 PiTextButton / provider 行 PiClickableRow / 保存 PrimaryButton）；web 293→306（index.html 4 个新 <button> + 4 个 id="btn-*" =
  // 8 锚点，pi-config-panel.js 5 个 click 监听：provider 行动态按钮、#btn-pi-config、#btn-pi-config-refresh、#btn-pi-config-close、
  // #pi-config-panel 遮罩委托）；表内 id 43→44（B-38 入表）；来源见 A12-BASELINE.md §6。
  // 2026-12-23 用户设置页改版复审：android 289→300（Settings.kt 75→86：SettingsHostSwitcher 主机卡片/使用按钮 + HostPluginsSection
  // 搜索/安装/删除/确认弹窗按钮）；web 306→308（plugin-admin.js 安装/删除 2 个 click 监听）；表内 id 44 不变；见 A12-BASELINE.md §6。
  // 2026-12-23 会话索引复制复审：web 308→311（index.html #btn-copy-session-info <button>+id 2 锚点 + actions.js click 监听 1）；
  // android 300 不变；表内 id 44 不变；见 A12-BASELINE.md §6。
  // 2026-12-23 会话行复制会话索引信息复审：web 311→314（index.html #btn-row-copy-session-info <button>+id 2 锚点 +
  // actions.js 行菜单 click 监听 1）；android 300 不变；表内 id 44 不变；见 A12-BASELINE.md §6。
  // 2026-12-23 并发 web bb17399 复审：web 314→318（index.html 附件预览 buttons +2 锚点；attachments.js click 监听 +2）；
  // android 300/表内 id 44 不变；见 A12-BASELINE.md §6。
  // 2026-12-24 sudo-bridge-r1 Lane3（web/android 掩码审批 UI）：android 299→304（+5：Ui.kt
  // `BridgeRequestDialog` 的 confirm allow/reject + password onValueChange/submit/cancel 交互入口）；
  // web 318→319（bridge-request.js 1 个动态按钮 click 监听；弹层动态创建不增 index.html 锚点）；表内 id 49 不变；见 A12-BASELINE.md §6。
  // 2026-12-25 web-group-ux-r2（分组/新建入口重设计）：android 304→306（Ui.kt 177：AddWorkspacesDialog 取消/确认按钮与
  // 已有工作区选择行 onValueChange/onClick 等真实交互入口；明细见 A12-BASELINE.md §6）。
  androidEntries: 306,
  // 2026-12-20 同上复审：250 → 254（+4：w1 #conn-dot 点击详情弹层、w2 dialogs.js 组头菜单 [data-group-act] 委托监听、
  // n4-web group-dir-picker.js 唯一 click 委托 + N4 弹层接线；明细见 A12-BASELINE.md §6）。
  // 2026-12-21 rewind-any-point-r1（N6）复审：254 → 259（+5：index.html 新增 #btn-open-rewind-picker
  // <button>+id 2 锚点 + #rewind-picker-close <button> 1 锚点；dialogs.js 开选择器 1 监听 + rewind-picker.js 弹层委托 1 监听）。
  // 2026-12-22 B-37 摘录图片分享卡片（share-card）：android 279→286（SelectableText 自定义工具栏 1 + ShareCardRender 4 + Ui 2 内联选择关闭/提示等）；web 286→293（index.html 5 button + share-card.js 2 click 监听）；表内 id 42→43（B-37 入表）；来源见 A12-BASELINE.md §6。
  // 2026-12-22 boot-GUI hub 侧 R3（user-todo-20261222）：259 → 286（+27：index.html 18 锚点 =
  // 设置入口 #btn-boot-list 2 + #boot-list 弹层 4 按钮 7 锚点 + #boot-inbox 弹层 3 按钮 5 锚点 +
  // 会话 ⋯ #btn-boot-inbox 2 + 组头 ⋮ #btn-boot-inbox-group 2；*.js 9 个 click 监听 = boot-panel.js 8
  // + dialogs.js #btn-boot-inbox 1；明细见 A12-BASELINE.md §6）。
  // 2026-12-25 web-group-ux-r2：web 319→329（index.html 新按钮 ../btn-group-remove、#add-workspaces-cancel/confirm、
  // #workspace-group-tabs 选中态 ⋯ 等真实交互入口；明细见 A12-BASELINE.md §6）。
  webEntries: 329,
  // 2026-12-20 dual-client-align-r2 g0 阶段 0：15（6 A + 9 B）→ 41（6 A + 35 B），随 INTENT-B 新增
  // B-10..B-35 行同步；阶段 2 保持 41。
  // 2026-12-21 user-todo-20261221-r3 spec-sync（B-36 附件多选入列计划入 INTENT-B）：41 → 42（6 A + 36 B）。
  // 2026-12-24 client-audit P0-2（B-39 斜杠命令语义统一入表）：44 → 45（6 A + 39 B）；无新增交互入口锚点。
  // 2026-12-24 client-audit P1-1（B-40 扩展 UI 请求状态机统一入表）：45 → 46（6 A + 40 B）；无新增交互入口锚点。
  // 2026-12-24 client-audit P1-2/P1-3（B-41 steer / B-42 切换计划统一入表）：46 → 48（6 A + 42 B）；无新增交互入口锚点。
  // 2026-12-24 client-audit P0 draft-semantics（B-43 内容编辑草稿入表）：48 → 49（6 A + 43 B）；无新增交互入口锚点（回退选择器动态行动态委托，不增静态 click 监听）。
  // 2026-12-24 client-audit P1-4（B-44..B-50 固定/分组/排队改序/entries/历史分页/locale 格式化/搜索路径夹具入表）：49 → 56（6 A + 50 B）；
  // android 入口锚点 304 / web 入口锚点 319 不变（纯函数夹具与实现分歧修正不新增交互入口）。
  tableIds: 56,
};

/**
 * A20：同名成对纯函数覆盖率读数（web `export function` × android 顶层 `fun`，大小写不敏感配对）。
 * 已覆盖 = 被 web 跨端夹具 runner import 或 INTENT-B.md 反引号登记。
 */
export function intentCoverageReport(root) {
  const webDir = resolveWebDir(root);
  const androidDir = path.join(root, ANDROID_REL);
  const androidFuns = new Set();
  for (const file of listFiles(androidDir, [".kt"])) {
    const text = stripComments(fs.readFileSync(file, "utf8"));
    for (const match of text.matchAll(/^(?:internal\s+)?fun\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)/gm)) {
      androidFuns.add(match[1].toLowerCase());
    }
  }
  const webFns = new Set();
  for (const file of listFiles(webDir, [".js"])) {
    const text = stripComments(fs.readFileSync(file, "utf8"));
    for (const match of text.matchAll(/^export function ([A-Za-z_$][\w$]*)/gm)) {
      webFns.add(match[1].toLowerCase());
    }
  }
  const pairs = [...webFns].filter((name) => androidFuns.has(name)).sort();
  const coveredNames = new Set();
  const bPath = path.join(root, B_REL);
  if (fs.existsSync(bPath)) {
    const bMd = fs.readFileSync(bPath, "utf8");
    for (const match of bMd.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)) {
      coveredNames.add(match[1].toLowerCase());
    }
  }
  const runnerPath = path.join(root, "pi-hub-server", "test", "web-parity-fixtures.mjs");
  const hasRunner = fs.existsSync(runnerPath);
  if (hasRunner) {
    const runner = fs.readFileSync(runnerPath, "utf8");
    for (const match of runner.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*"[^"]+"/g)) {
      for (const part of match[1].split(",")) {
        const name = part.trim().split(/\s+as\s+/)[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name)) coveredNames.add(name.toLowerCase());
      }
    }
  }
  const covered = pairs.filter((name) => coveredNames.has(name)).length;
  return { pairs: pairs.length, covered, uncovered: pairs.length - covered, hasRunner };
}

/** A12：交互入口白名单基线计数报告（不含判定；判定在 runCheck 里按 A12_ENTRY_BASELINE 棘轮比对）。 */
export function a12Report(root) {
  const androidDir = path.join(root, ANDROID_REL);
  const webDir = resolveWebDir(root);
  const androidPresent = fs.existsSync(androidDir);
  const webPresent = fs.existsSync(path.join(webDir, "index.html"));
  let androidEntries = 0;
  const androidByFile = {};
  for (const file of listFiles(androidDir, [".kt"])) {
    const text = fs.readFileSync(file, "utf8");
    const count = (text.match(/\bon(?:Click|LongClick|ValueChange)\s*=|combinedClickable/g) ?? []).length;
    if (count) androidByFile[path.basename(file)] = count;
    androidEntries += count;
  }
  let webEntries = 0;
  const webBtnIds = new Set();
  const indexHtml = path.join(webDir, "index.html");
  if (fs.existsSync(indexHtml)) {
    const html = fs.readFileSync(indexHtml, "utf8");
    webEntries += (html.match(/<button\b/g) ?? []).length + (html.match(/id="btn-/g) ?? []).length;
    for (const match of html.matchAll(/id="(btn-[^"]*)"/g)) webBtnIds.add(match[1]);
  }
  for (const file of listFiles(webDir, [".js"])) {
    const text = fs.readFileSync(file, "utf8");
    webEntries += (text.match(/addEventListener\(\s*["']click["']/g) ?? []).length;
  }
  return { androidEntries, webEntries, androidByFile, webBtnIds: [...webBtnIds].sort(), androidPresent, webPresent };
}

/**
 * 在 `<root>` 上跑全部判据。返回 { fails, skips, info, accounts, rows }。
 * 纯判定，不打印、不退出 —— 命令行与 `--selftest` 共用这一份逻辑。
 */
export function runCheck(root) {
  const fails = [];
  const skips = [];
  const info = [];
  const accounts = [];
  const addFail = (code, detail) => fails.push({ code, detail });
  const addAccount = (text) => accounts.push(text);

  const aPath = path.join(root, A_REL);
  const bPath = path.join(root, B_REL);
  if (!fs.existsSync(aPath)) {
    addFail("A-parse", `缺冻结的 A 级意图表 ${aPath}（用 --root 指向 suite 根）`);
  }
  if (!fs.existsSync(bPath)) {
    addFail("B-parse", `缺 B 级意图表 ${bPath}（用 --root 指向 suite 根）`);
  }
  if (fails.length) return { fails, skips, info, accounts, rows: [] };

  const aMd = fs.readFileSync(aPath, "utf8");
  const bMd = fs.readFileSync(bPath, "utf8");
  const aTable = parseATable(aMd);
  const bTable = parseBTable(bMd);
  for (const failure of aTable.fails) addFail("A-parse", failure.detail);
  for (const failure of bTable.fails) addFail("B-parse", failure.detail);
  if (aTable.fails.length || bTable.fails.length) return { fails, skips, info, accounts, rows: bTable.rows };

  // ---- A 级表冻结校验（只读）：id 集不得变、不得混入 B- 行 ----
  const aRowIds = aTable.rows.map((row) => row.id);
  for (const row of aTable.rows) {
    if (/^B-/.test(row.id)) addFail("A-frozen", `A 级冻结表出现 B 级 id=${row.id}（B 级必须另立 INTENT-B.md）`);
  }
  const frozenMissing = A_INTENT_IDS.filter((id) => !aRowIds.includes(id));
  if (frozenMissing.length) addFail("A-frozen", `A 级冻结表缺 id：${frozenMissing.join(",")}（INTENT.md 一行不改）`);

  // ---- B 级表 id 校验 ----
  const bIds = new Set();
  for (const row of bTable.rows) {
    if (!/^B-\d+$/.test(row.id)) addFail("B-id", `B 级表第 ${row.lineNo} 行 id=\`${row.id}\` 不是 B-<n> 形态`);
    if (bIds.has(row.id)) addFail("B-id", `B 级表 id=${row.id} 重复（第 ${row.lineNo} 行）`);
    if (A_INTENT_IDS.includes(row.id)) addFail("B-id", `B 级表 id=${row.id} 与 A 级冻结 id 撞名`);
    bIds.add(row.id);
  }
  info.push(`A 表=${aTable.rows.length} 行（冻结只读）；B 表=${bTable.rows.length} 行（${[...bIds].join(",")}）`);

  // ---- 源码扫描面 + 标记 ----
  const androidDir = path.join(root, ANDROID_REL);
  const webDir = resolveWebDir(root);
  const sides = [
    { name: "android", dir: androidDir, exts: [".kt"] },
    { name: "web", dir: webDir, exts: [".js", ".html"] },
  ];
  const markersBySide = { android: [], web: [] };
  const sideExists = {};
  // 声明函数的「定义所在侧」：用于把 B 表纯函数列里的多个函数分到 android / web 两端（P2-2）。
  const definedBySide = { android: new Set(), web: new Set() };
  const ANDROID_FUN_DEF_RE = /\bfun\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)\s*\(/g;
  const WEB_FUN_DEF_RE = /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w*)\s*\(/g;
  for (const side of sides) {
    sideExists[side.name] = fs.existsSync(side.dir);
    if (!sideExists[side.name]) {
      skips.push(`${side.name} 源码缺席（${side.dir}）：这一端的窗口/反向扫没跑，SKIP 不是 PASS`);
      continue;
    }
    const defRe = side.name === "android" ? ANDROID_FUN_DEF_RE : WEB_FUN_DEF_RE;
    for (const file of listFiles(side.dir, side.exts)) {
      const text = fs.readFileSync(file, "utf8");
      if (side.exts.includes(".kt") || side.exts.includes(".js")) {
        // 定义侧识别先剥注释：注释里的伪 fun/function 不算定义（P2-N4）；标记扫描仍读原文（标记本身在注释里）。
        for (const match of stripComments(text).matchAll(defRe)) definedBySide[side.name].add(match[1]);
      }
      for (const mark of scanIntentMarkers(text)) {
        markersBySide[side.name].push({ id: mark.id, file: relOf(root, file), line: mark.line });
      }
    }
  }
  const declaredBySideOf = (pureCell) => {
    const specs = parseDeclaredFunctions(pureCell);
    const bySide = { android: [], web: [] };
    for (const spec of specs) {
      const sides = spec.sides.length
        ? spec.sides
        : ["android", "web"].filter((side) => definedBySide[side].has(spec.name));
      for (const side of sides) if (!bySide[side].includes(spec.name)) bySide[side].push(spec.name);
    }
    return { all: specs.map((spec) => spec.name), specs, android: bySide.android, web: bySide.web };
  };
  // A11 定义侧硬化：表的声明是真源，每个声明函数必须在所属端源码里找得到真实定义（剥注释后）。
  const checkDeclaredDefinitions = (row, declaredBySide) => {
    for (const spec of declaredBySide.specs) {
      if (spec.sides.length) {
        for (const side of spec.sides) {
          if (!sideExists[side]) continue;
          if (!definedBySide[side].has(spec.name)) {
            addFail(
              "A11-no-definition",
              `${row.id} ${side} 声明函数 ${spec.name} 在 ${side} 源码里找不到真实定义（定义被删或只留在注释里；声明以 INTENT-B 为真源）`,
            );
          }
        }
      } else if (sideExists.android && sideExists.web) {
        if (!definedBySide.android.has(spec.name) && !definedBySide.web.has(spec.name)) {
          addFail(
            "A11-no-definition",
            `${row.id} 声明函数 ${spec.name} 在 android/web 源码里都找不到真实定义（定义被删或只留在注释里；声明以 INTENT-B 为真源）`,
          );
        }
      }
    }
  };

  // ---- A15：不做格（A 表 + B 表） ----
  for (const row of aTable.rows) {
    for (const side of ["android", "web"]) checkNotDo("A 表", row, side, markersBySide, addFail);
  }
  for (const row of bTable.rows) {
    for (const side of ["android", "web"]) checkNotDo("B 表", row, side, markersBySide, addFail);
  }

  // ---- A11：落点窗口 + B 标记窗口须出现声明纯函数/动作调用（按 (落点, 侧, 函数名) 逐函数断言） ----
  for (const row of bTable.rows) {
    const declaredBySide = declaredBySideOf(rawCell(row, "pure"));
    checkDeclaredDefinitions(row, declaredBySide);
    for (const side of ["android", "web"]) {
      const cell = rawCell(row, side);
      if (!declaresImpl(cell)) continue; // 不做格（A15 已判）
      if (isUnabstracted(cell)) {
        addAccount(`${row.id} ${side}：落点标未抽象/待抽，A11 窗口断言未跑（记账，仍判红）`);
        addFail("unabstracted", `${row.id} ${side} 落点标未抽象/待抽（不假绿：默认必红，无记账豁免开关）`);
        continue;
      }
      const declared = declaredBySide[side];
      if (!declared.length) {
        addFail(
          "A11-no-declared-function",
          `${row.id} ${side} 有落点，但「可用性/落点纯函数」列没有可识别的 ${side} 端函数名（反引号纯标识符且在 ${side} 源码有定义）：声明=${declaredBySide.all.join("/") || "无"}`,
        );
        continue;
      }
      const refs = parseLandingRefs(cell);
      if (!refs.length) {
        addFail("A11-landing-missing", `${row.id} ${side} 落点缺 path:行号：「${cell}」`);
        continue;
      }
      const callRe = new RegExp(`\\b(${declared.map(escapeRe).join("|")})\\s*\\(`);
      const windows = [];
      for (const ref of refs) {
        const full = resolveRooted(root, ref.file);
        if (!fs.existsSync(full)) {
          addFail("A11-landing-missing-file", `${row.id} ${side} 落点文件不存在：${ref.file}`);
          continue;
        }
        const window = windowAround(fs.readFileSync(full, "utf8"), ref.line, 25);
        windows.push({ ref, text: window });
        if (!callRe.test(window)) {
          addFail("A11-missing-call", `${row.id} ${side} 落点 ${ref.file}:${ref.line} ±25 行内没有声明的函数调用（${declared.join("/")}）`);
        }
      }
      for (const name of declared) {
        const fnRe = new RegExp(`\\b${escapeRe(name)}\\s*\\(`);
        if (!windows.some(({ text }) => fnRe.test(text))) {
          addFail(
            "A11-missing-call",
            `${row.id} ${side} 声明函数 ${name} 在全部落点窗口（${refs.map((ref) => `${ref.file}:${ref.line}`).join(", ")}）±25 行内都没有调用`,
          );
        }
      }
    }
  }
  const bById = new Map(bTable.rows.map((row) => [row.id, row]));
  for (const side of ["android", "web"]) {
    for (const mark of markersBySide[side]) {
      if (!/^B-/.test(mark.id)) continue;
      const row = bById.get(mark.id);
      if (!row) {
        addFail("A11-marker-unknown", `${side} 源码 ${mark.file}:${mark.line} 有 intent:${mark.id} 标记，但 B 表没有这一行`);
        continue;
      }
      if (!declaresImpl(row[side])) continue; // 不做端标记由 A15-marker 判
      const declared = declaredBySideOf(rawCell(row, "pure"))[side];
      if (!declared.length) continue;
      const window = windowAround(fs.readFileSync(resolveRooted(root, mark.file), "utf8"), mark.line, 25);
      const callRe = new RegExp(`\\b(${declared.map(escapeRe).join("|")})\\s*\\(`);
      if (!callRe.test(window)) {
        addFail("A11-marker-window", `${side} ${mark.file}:${mark.line} 的 intent:${mark.id} 标记 ±25 行内没有声明函数调用（${declared.join("/")}）`);
      }
    }
  }

  // ---- A16：斜杠命令语义静态防回归（client-audit P0-2；正控=真源码，阴控=--selftest 删片段） ----
  const SLASH_GATE_CHECKS = [
    {
      side: "android",
      file: path.join(ANDROID_REL, "Api.kt"),
      needle: 'optJSONArray("subcommands")',
      why: "Api.kt 必须解析 GET /v1/commands 的只增字段 subcommands",
    },
    {
      side: "android",
      file: path.join(ANDROID_REL, "NativeSlash.kt"),
      needle: "cmd?.subcommands",
      why: "NativeSlash.kt 必须消费 subcommands（slashArgumentCandidates）",
    },
    {
      side: "android",
      file: path.join(ANDROID_REL, "NativeSlash.kt"),
      needle: "fun slashArgumentCandidates(",
      why: "NativeSlash.kt 必须定义 slashArgumentCandidates",
    },
    {
      side: "android",
      file: path.join(ANDROID_REL, "NativeSlash.kt"),
      needle: "fun slashCompletionAt(",
      why: "NativeSlash.kt 必须定义 slashCompletionAt",
    },
    {
      side: "android",
      file: path.join(ANDROID_REL, "Ui.kt"),
      needle: "slashCompletionAt(",
      why: "Ui.kt 输入栏补全落点（slashCompletionAt）必须存在",
    },
    {
      side: "android",
      file: path.join(ANDROID_REL, "Ui.kt"),
      needle: "slashArgumentCandidates(",
      why: "Ui.kt 必须接子命令参数候选（slashArgumentCandidates）",
    },
    {
      side: "android",
      file: path.join(ANDROID_REL, "Ui.kt"),
      needle: "slashCandidates(",
      why: "Ui.kt 必须接命令名候选（slashCandidates）",
    },
    {
      side: "web",
      file: path.join(WEB_REL, "model-update.js"),
      needle: 'source === "extension"',
      why: "web canonical model-update.js 必须认 source === extension",
    },
    {
      side: "web",
      file: path.join(WEB_REL, "composer.js"),
      needle: "slashArgumentCandidates(",
      why: "web composer.js 补全必须接 slashArgumentCandidates",
    },
  ];
  let a16Hits = 0;
  for (const check of SLASH_GATE_CHECKS) {
    if (!sideExists[check.side]) continue;
    const full = resolveRooted(root, check.file);
    if (!fs.existsSync(full)) {
      addFail("A16-slash-parity", `斜杠补全落点缺文件 ${check.file}（${check.why}）`);
      continue;
    }
    if (!fs.readFileSync(full, "utf8").includes(check.needle)) {
      addFail("A16-slash-parity", `${check.file} 缺「${check.needle}」：${check.why}`);
    } else {
      a16Hits += 1;
    }
  }
  info.push(`A16 斜杠语义静态面：命中 ${a16Hits}/${SLASH_GATE_CHECKS.length}（android 消费 subcommands + 补全落点 + web canonical）`);

  // ---- A17：扩展 UI 请求状态机/载荷语义/框架对话框静态防回归（client-audit P1-1） ----
  // 正控=真源码；阴控=--selftest 分别删 model 导出、让 confirm 拒绝写 cancelled、复现自绘全屏遮罩、删 web 倒计时接线。
  const uiReqFiles = {
    webModel: path.join(resolveWebDir(root), "model-ui-request.js"),
    webView: path.join(resolveWebDir(root), "ui-request.js"),
    androidModel: path.join(root, ANDROID_REL, "UiRequestState.kt"),
    androidVm: path.join(root, ANDROID_REL, "ViewModel.kt"),
    androidUi: path.join(root, ANDROID_REL, "Ui.kt"),
  };
  const readUiReq = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
  const uiReqNeedles = [
    {
      side: "web",
      key: "webModel",
      needles: [
        "export function uiRequestApply(",
        "export function uiRequestPayload(",
        "export function uiRequestRemainingMs(",
        "export function uiRequestExpired(",
        "export function uiRequestErrorKey(",
      ],
      why: "web model-ui-request.js 必须导出队列/载荷/倒计时/错误键纯函数",
    },
    {
      side: "android",
      key: "androidModel",
      needles: [
        "fun uiRequestApply(",
        "fun uiRequestPayload(",
        "fun uiRequestRemainingMs(",
        "fun uiRequestExpired(",
        "fun uiRequestErrorKey(",
      ],
      why: "android UiRequestState.kt 必须定义队列/载荷/倒计时/错误键纯函数",
    },
    {
      side: "web",
      key: "webView",
      needles: [
        "uiRequestApply(",
        "uiRequestPayload(",
        "uiRequestErrorKey(",
        "uiRequestRemainingMs(",
        "uiRequestExpired(",
      ],
      why: "web ui-request.js 必须接纯函数（队列/载荷/错误键/倒计时）",
    },
    {
      side: "android",
      key: "androidVm",
      needles: ["uiRequestApply(", "uiRequestPayload(", "uiRequestErrorKey("],
      why: "android ViewModel.kt 必须接队列/载荷/错误键纯函数",
    },
    {
      side: "android",
      key: "androidUi",
      needles: ["uiRequestRemainingMs(", "uiRequestExpired("],
      why: "android Ui.kt 倒计时必须走纯函数",
    },
  ];
  let a17Hits = 0;
  let a17Total = 0;
  for (const spec of uiReqNeedles) {
    if (!sideExists[spec.side]) continue;
    const text = readUiReq(uiReqFiles[spec.key]);
    a17Total += spec.needles.length;
    if (text === null) {
      addFail("A17-ui-request-parity", `缺文件 ${relOf(root, uiReqFiles[spec.key])}（${spec.why}）`);
      continue;
    }
    for (const needle of spec.needles) {
      if (!text.includes(needle)) {
        addFail("A17-ui-request-parity", `${relOf(root, uiReqFiles[spec.key])} 缺「${needle}」：${spec.why}`);
      } else {
        a17Hits += 1;
      }
    }
  }
  // confirm 拒绝载荷冻结：android confirm body 不得写 cancelled，web 渲染层不得直接写 cancelled 字面量（统一走 uiRequestPayload）。
  const vmText = readUiReq(uiReqFiles.androidVm);
  const webViewText = readUiReq(uiReqFiles.webView);
  const webModelText = readUiReq(uiReqFiles.webModel);
  const androidModelText = readUiReq(uiReqFiles.androidModel);
  if (sideExists.android && vmText !== null) {
    const bodyMatch = /fun confirmUiRequest\([^)]*\)\s*\{([\s\S]*?)\n    \}/.exec(vmText);
    if (!bodyMatch) {
      addFail("A17-ui-request-parity", "ViewModel.kt 缺 confirmUiRequest 函数体");
    } else {
      const body = bodyMatch[1];
      if (!body.includes("uiRequestPayload(")) {
        addFail("A17-ui-request-parity", "confirmUiRequest 必须走 uiRequestPayload（拒绝 => {confirmed:false}）");
      }
      if (/["']cancelled["']/.test(body)) {
        addFail("A17-confirm-reject-cancelled", "confirmUiRequest 拒绝分支不得发 cancelled（应 uiRequestPayload reject => {confirmed:false}）");
      }
    }
  }
  if (sideExists.web && webViewText !== null) {
    if (/\bcancelled\b/.test(webViewText)) {
      addFail("A17-confirm-reject-cancelled", "web ui-request.js 不得直接写 cancelled 载荷（统一走 uiRequestPayload）");
    }
  }
  if (webModelText !== null && (!webModelText.includes("{ cancelled: true }") || !webModelText.includes("{ confirmed: false }"))) {
    addFail("A17-confirm-reject-cancelled", "web model-ui-request.js 必须冻结取消 { cancelled: true } 与 confirm 拒绝 { confirmed: false } 两套载荷");
  }
  if (androidModelText !== null && (!androidModelText.includes('"cancelled" to true') || !androidModelText.includes('"confirmed" to false'))) {
    addFail("A17-confirm-reject-cancelled", "android UiRequestState.kt 必须冻结取消 cancelled=true 与 confirm 拒绝 confirmed=false 两套载荷");
  }
  // android 对话框框架化：UiRequestOverlay 必须用 M3 AlertDialog/Dialog，不得再出现自绘全屏遮罩（fillMaxSize + 0.42f scrim）。
  const uiText = readUiReq(uiReqFiles.androidUi);
  if (sideExists.android && uiText !== null) {
    const start = uiText.indexOf("private fun UiRequestOverlay");
    const mainMarker = "/* -------------------------------- Main";
    const markerAt = start >= 0 ? uiText.indexOf(mainMarker, start) : -1;
    const end = start >= 0 ? (markerAt > start ? markerAt : Math.min(uiText.length, start + 9000)) : -1;
    const body = start >= 0 ? uiText.slice(start, end) : "";
    if (!body) {
      addFail("A17-ui-request-parity", "Ui.kt 缺 UiRequestOverlay");
    } else {
      if (!/AlertDialog\s*\(/.test(body) && !/\bDialog\s*\(/.test(body)) {
        addFail("A17-ui-request-parity", "UiRequestOverlay 必须用 M3 AlertDialog/Dialog 承载（框架化）");
      }
      if (/fillMaxSize\s*\(/.test(body) || /Color\.Black\.copy\s*\(\s*alpha\s*=\s*0\.42f/.test(body)) {
        addFail("A17-android-scrim", "UiRequestOverlay 不得再出现自绘 Box 全屏遮罩（fillMaxSize + 0.42f scrim）");
      }
      if (!/RadioButton\s*\(/.test(body)) {
        addFail("A17-ui-request-parity", "UiRequestOverlay 的 select 选项必须用 RadioButton/可选行");
      }
      if (!/TextButton\s*\(/.test(body)) {
        addFail("A17-ui-request-parity", "UiRequestOverlay 的 confirm 按钮必须用 TextButton");
      }
    }
  }
  // 409 专用错误键 i18n 两端键表都存在（web 本轮补键；android 既有）。
  if (sideExists.web) {
    for (const rel of ["pi-hub-web/i18n.zh-CN.js", "pi-hub-web/i18n.en.js"]) {
      const text = readUiReq(resolveRooted(root, rel));
      if (text === null || !text.includes('"error.unknown_ui_request"')) {
        addFail("A17-ui-request-parity", `${rel} 缺 error.unknown_ui_request 键（409 专用错误键两端统一）`);
      }
    }
  }
  info.push(`A17 扩展 UI 请求静态面：命中 ${a17Hits}/${a17Total}（纯函数落点 + confirm 拒绝载荷 + AlertDialog/无自绘遮罩 + 409 i18n 键）`);


  // ---- A18：子代理 steer/switch 语义静态防回归（client-audit P1-2/P1-3） ----
  // 正控=真源码；阴控=--selftest 复现旧 reason 词表 / 200..299 成功判据 / 缺回执键表行 / 缺世代号纯函数。
  const subagentRel = { web: path.join(WEB_REL, "subagent.js"), android: path.join(ANDROID_REL, "SubagentRuns.kt") };
  const readSubagent = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
  const subagentText = {
    // web 渲染层 `subagent.js` + L1 纯模块 `model-subagent.js`（A14：B 表声明的纯函数定义在纯模块里）
    web: sideExists.web
      ? [resolveRooted(root, subagentRel.web), resolveRooted(root, "pi-hub-web/model-subagent.js")]
          .map(readSubagent)
          .filter((text) => text !== null)
          .join("\n") || null
      : null,
    android: sideExists.android ? readSubagent(path.join(root, subagentRel.android)) : null,
  };
  const subagentNeedles = [
    { side: "web", needle: "export function steerPlan(", why: "web canonical steerPlan 必须存在" },
    { side: "web", needle: "export function steerResultText(", why: "web canonical steerResultText 必须存在" },
    { side: "web", needle: "export function subagentSwitchPlan(", why: "web canonical subagentSwitchPlan 必须存在" },
    { side: "web", needle: "export function nextSubagentToken(", why: "web 必须导出 nextSubagentToken（与安卓同世代号口径）" },
    { side: "web", needle: 'key === "202"', why: "web 回执成功判据只认 202" },
    { side: "android", needle: "fun subagentSteerPlan(", why: "android SubagentRuns.kt 必须定义 subagentSteerPlan" },
    { side: "android", needle: "fun subagentSteerReply(", why: "android SubagentRuns.kt 必须定义 subagentSteerReply" },
    { side: "android", needle: "fun subagentChildSwitchPlan(", why: "android SubagentRuns.kt 必须定义 subagentChildSwitchPlan" },
    { side: "android", needle: "fun nextSubagentToken(", why: "android SubagentRuns.kt 必须定义 nextSubagentToken" },
    { side: "android", needle: 'key == "202"', why: "android 回执成功判据只认 202（与 web 同）" },
  ];
  const subagentVocab = [
    '"server_no_steer"', '"not_steerable"', '"unknown_run"', '"invalid_session"', '"empty_text"',
    '"no_subagents"', '"already_open"', '"no_child_session"',
    '"409 not_alive"', '"409 not_steerable"', '"409 server_no_steer"', '"400 invalid_text"', '"404 unknown_run"',
  ];
  const subagentForbidden = ["bad_run_id", "bad_session_id", "status in 200..299", "status >= 200", "status < 300"];
  let a18Hits = 0;
  let a18Total = 0;
  for (const side of ["web", "android"]) {
    if (!sideExists[side]) continue;
    const text = subagentText[side];
    if (text === null) {
      addFail("A18-subagent-parity", `缺文件 ${subagentRel[side]}（子代理 steer/switch 语义落点）`);
      continue;
    }
    for (const spec of subagentNeedles.filter((item) => item.side === side)) {
      a18Total += 1;
      if (text.includes(spec.needle)) a18Hits += 1;
      else addFail("A18-subagent-parity", `${subagentRel[side]} 缺「${spec.needle}」：${spec.why}`);
    }
    for (const needle of subagentVocab) {
      a18Total += 1;
      if (text.includes(needle)) a18Hits += 1;
      else addFail("A18-subagent-parity", `${subagentRel[side]} 缺词表锚点「${needle}」（两端 reason/回执键表必须同词表）`);
    }
    for (const bad of subagentForbidden) {
      if (text.includes(bad)) {
        addFail("A18-subagent-parity", `${subagentRel[side]} 出现漂移词/旧成功判据「${bad}」（必须与 web canonical 同一词表且只认 202）`);
      }
    }
  }
  // 判定顺序锚点：能力位 → steerable → runId → session → text（两端函数体按此顺序出现）。
  const subagentOrder = [
    {
      side: "web",
      head: "export function steerPlan(",
      tokens: ["hasSteerCapability(", "steerable === false", '"unknown_run"', '"invalid_session"', '"empty_text"'],
    },
    {
      side: "android",
      head: "fun subagentSteerPlan(",
      tokens: [
        "subagentSteerAvailable(capabilities)",
        "steerable == false",
        "SUBAGENT_UNKNOWN_RUN_REASON",
        "SUBAGENT_INVALID_SESSION_REASON",
        "SUBAGENT_EMPTY_TEXT_REASON",
      ],
    },
  ];
  for (const spec of subagentOrder) {
    if (!sideExists[spec.side]) continue;
    const text = subagentText[spec.side];
    if (text === null) continue;
    a18Total += 1;
    const start = text.indexOf(spec.head);
    const end = start >= 0 ? text.indexOf("\n}", start) : -1;
    const body = start >= 0 && end > start ? text.slice(start, end) : "";
    let last = -1;
    let ordered = body.length > 0;
    for (const token of spec.tokens) {
      const at = body.indexOf(token);
      if (at < 0 || at < last) {
        ordered = false;
        break;
      }
      last = at;
    }
    if (ordered) a18Hits += 1;
    else addFail("A18-subagent-parity", `${subagentRel[spec.side]} 的 ${spec.head} 判定顺序漂移（应：能力位→steerable→runId→session→text）`);
  }
  info.push(`A18 子代理 steer/switch 静态面：命中 ${a18Hits}/${a18Total}（两端纯函数落点 + reason 词表 + 202-only 成功判据 + 判定顺序）`);

  // ---- A19：内容编辑草稿静态防回归（client-audit P0 draft-semantics） ----
  // 正控=真源码；阴控=--selftest 删保存/恢复/清理分支与 HostPrefs scope 必红。
  const draftFiles = {
    webPure: path.join(resolveWebDir(root), "model-drafts.js"),
    webInline: path.join(resolveWebDir(root), "inline-edit.js"),
    webRewind: path.join(resolveWebDir(root), "rewind-picker.js"),
    webStore: path.join(resolveWebDir(root), "draft-edits.js"),
    androidPure: path.join(root, ANDROID_REL, "Drafts.kt"),
    androidVm: path.join(root, ANDROID_REL, "ViewModel.kt"),
    androidUi: path.join(root, ANDROID_REL, "Ui.kt"),
    androidHost: path.join(root, ANDROID_REL, "HostPrefs.kt"),
    androidApi: path.join(root, ANDROID_REL, "Api.kt"),
  };
  const readDraft = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
  const draftNeedles = [
    { key: "webPure", needle: "export function draftRecordKey(", why: "web model-drafts.js 必须定义 draftRecordKey" },
    { key: "webPure", needle: "export function draftSourceHash(", why: "web model-drafts.js 必须定义 draftSourceHash" },
    { key: "webPure", needle: "export function draftStatus(", why: "web model-drafts.js 必须定义 draftStatus" },
    { key: "webPure", needle: "export function draftPayloadEncode(", why: "web model-drafts.js 必须定义 draftPayloadEncode" },
    { key: "webPure", needle: "export function draftPayloadDecode(", why: "web model-drafts.js 必须定义 draftPayloadDecode" },
    { key: "webPure", needle: "export function capDraftEditKeys(", why: "web model-drafts.js 必须定义 capDraftEditKeys" },
    { key: "webPure", needle: "export function draftRetentionPlan(", why: "web model-drafts.js 必须定义 draftRetentionPlan" },
    { key: "webInline", needle: "draftRecordKey(", why: "web inline-edit.js 必须按 recordKey 读写编辑草稿" },
    { key: "webInline", needle: "loadDraftEdit(", why: "web inline-edit.js 必须恢复草稿（loadDraftEdit）" },
    { key: "webInline", needle: "saveDraftEdit(", why: "web inline-edit.js 必须保存草稿（saveDraftEdit）" },
    { key: "webInline", needle: "dropDraftEdit(", why: "web inline-edit.js 必须清理草稿（dropDraftEdit）" },
    { key: "webInline", needle: "draftStatus(", why: "web inline-edit.js 必须走 draftStatus" },
    { key: "webInline", needle: "draftSourceHash(", why: "web inline-edit.js 必须记 sourceHash" },
    { key: "webRewind", needle: "startRewindEdit(", why: "web rewind-picker.js 必须有 rewind-edit 入口（startRewindEdit）" },
    { key: "webRewind", needle: "listDraftEdits(", why: "web rewind-picker.js 必须能恢复 rewind-edit 草稿" },
    { key: "webStore", needle: "capDraftEditKeys(", why: "web draft-edits.js 索引必须按 20 条独立配额裁剪" },
    { key: "webStore", needle: "encodeDrafts([[recordKey, payloadJson]])", why: "web draft-edits.js 必须复用 encodeDrafts 存 payload" },
    { key: "androidPure", needle: "internal fun draftRecordKey(", why: "android Drafts.kt 必须定义 draftRecordKey" },
    { key: "androidPure", needle: "internal fun draftSourceHash(", why: "android Drafts.kt 必须定义 draftSourceHash" },
    { key: "androidPure", needle: "internal fun draftStatus(", why: "android Drafts.kt 必须定义 draftStatus" },
    { key: "androidPure", needle: "internal fun encodeDraftEditRecord(", why: "android Drafts.kt 必须定义 encodeDraftEditRecord" },
    { key: "androidPure", needle: "internal fun parseDraftEditRecord(", why: "android Drafts.kt 必须定义 parseDraftEditRecord" },
    { key: "androidPure", needle: "internal fun capDraftEditKeys(", why: "android Drafts.kt 必须定义 capDraftEditKeys" },
    { key: "androidPure", needle: "internal fun draftRetentionPlan(", why: "android Drafts.kt 必须定义 draftRetentionPlan" },
    { key: "androidPure", needle: "internal fun encodeDraftEdits(", why: "android Drafts.kt 必须定义 encodeDraftEdits" },
    { key: "androidPure", needle: "internal fun decodeDraftEdits(", why: "android Drafts.kt 必须定义 decodeDraftEdits" },
    { key: "androidVm", needle: "parseDraftEditRecord(", why: "android ViewModel 必须恢复草稿（parseDraftEditRecord）" },
    { key: "androidVm", needle: "encodeDraftEditRecord(", why: "android ViewModel 必须保存草稿（encodeDraftEditRecord）" },
    { key: "androidVm", needle: "dropEditDraftsForTarget(", why: "android ViewModel 必须在发送成功/失败清理草稿" },
    { key: "androidVm", needle: "prefs.draftEdits =", why: "android ViewModel 必须落盘 prefs.draftEdits" },
    { key: "androidUi", needle: "onEditDraftChange", why: "android Ui.kt 行内编辑必须回写草稿" },
    { key: "androidUi", needle: "onRewindDraftChange", why: "android Ui.kt 回滚重编必须回写草稿" },
    { key: "androidHost", needle: '"draftEdits" to PrefScope.HOST,', why: "android HostPrefs 必须登记 draftEdits 为 HOST scope" },
    { key: "androidApi", needle: "var draftEdits: Map<String, String>", why: "android Api.kt 必须暴露 draftEdits prefs" },
  ];
  const draftText = Object.fromEntries(Object.entries(draftFiles).map(([key, file]) => [key, readDraft(file)]));
  let a19Hits = 0;
  let a19Total = 0;
  for (const spec of draftNeedles) {
    const text = draftText[spec.key];
    if (text === null) {
      const side = spec.key.startsWith("web") ? "web" : "android";
      if (sideExists[side]) {
        a19Total += 1;
        addFail("A19-edit-draft-parity", `缺文件 ${relOf(root, draftFiles[spec.key])}（${spec.why}）`);
      }
      continue;
    }
    a19Total += 1;
    if (text.includes(spec.needle)) a19Hits += 1;
    else addFail("A19-edit-draft-parity", `${relOf(root, draftFiles[spec.key])} 缺「${spec.needle}」：${spec.why}`);
  }
  info.push(`A19 内容编辑草稿静态面：命中 ${a19Hits}/${a19Total}（两端纯函数 + web 保存/恢复/清理分支 + android draftEdits scope/接线）`);

  // ---- A14：渲染层不得定义与 A/B 表声明同名的 fun/function（只调用不红） ----
  const declaredNames = new Set([
    ...extractATablePureNames(aMd),
    ...bTable.rows.flatMap((row) => backtickedIdentifiers(rawCell(row, "pure"))),
  ]);
  const baselineKeys = new Set(A14_LEGACY_BASELINE.map((entry) => `${entry.file}#${entry.name}`));
  const webRender = sideExists.web
    ? listFiles(webDir, [".js"]).filter((file) => /\b(document|window)\./.test(fs.readFileSync(file, "utf8")))
    : [];
  const androidRender = sideExists.android
    ? listFiles(androidDir, [".kt"]).filter((file) => /^import androidx\.compose/m.test(fs.readFileSync(file, "utf8")))
    : [];
  let baselineHits = 0;
  const reportDef = (file, name, line) => {
    if (!declaredNames.has(name)) return;
    const key = `${relOf(root, file)}#${name}`;
    if (baselineKeys.has(key)) {
      baselineHits += 1;
      return;
    }
    addFail("A14-render-defines-pure", `${relOf(root, file)}:${line} 渲染层定义了与 A/B 表声明同名的函数 \`${name}\`（只允许调用 L1 纯函数，A14）`);
  };
  for (const file of webRender) {
    const text = stripComments(fs.readFileSync(file, "utf8"));
    for (const match of text.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w*)\s*\(/g)) {
      reportDef(file, match[1], text.slice(0, match.index).split("\n").length);
    }
  }
  for (const file of androidRender) {
    const text = stripComments(fs.readFileSync(file, "utf8"));
    for (const match of text.matchAll(/(?:^|\n)\s*(?:internal\s+|private\s+|public\s+|override\s+|suspend\s+)*fun\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)\s*\(/g)) {
      reportDef(file, match[1], text.slice(0, match.index).split("\n").length);
    }
  }
  info.push(`A14 渲染层扫描：web=${webRender.length} 个 DOM 文件，android=${androidRender.length} 个 Compose 文件；声明名=${declaredNames.size} 个；存量基线命中=${baselineHits}/${A14_LEGACY_BASELINE.length}`);
  if (baselineHits < A14_LEGACY_BASELINE.length) {
    info.push(`A14 存量基线有 ${A14_LEGACY_BASELINE.length - baselineHits} 条已不再命中（可收缩 A14_LEGACY_BASELINE，只减不增）`);
  }

  // ---- A12：交互入口白名单基线棘轮（只减不增；任一指标超冻结基线即红） ----
  const a12 = a12Report(root);
  const a12Metrics = [
    { label: "android 入口锚点", actual: a12.androidEntries, baseline: A12_ENTRY_BASELINE.androidEntries },
    { label: "web 入口锚点", actual: a12.webEntries, baseline: A12_ENTRY_BASELINE.webEntries },
    { label: "表内 A/B id", actual: aTable.rows.length + bTable.rows.length, baseline: A12_ENTRY_BASELINE.tableIds },
  ];
  const a12Readings = a12Metrics.map((metric) => `${metric.label}=${metric.actual}（基线 ${metric.baseline}）`).join("，");
  const a12Exceeded = a12Metrics.filter((metric) => metric.actual > metric.baseline);
  for (const metric of a12Exceeded) {
    addFail(
      "A12-ratchet",
      `A12 入口基线棘轮超基线：${metric.label}=${metric.actual} > 冻结基线 ${metric.baseline}（只减不增；确需新增入口须先复审并同步 A12-BASELINE 与脚本内基线）`,
    );
  }
  if (!a12.androidPresent || !a12.webPresent) {
    const absent = [a12.androidPresent ? null : "android", a12.webPresent ? null : "web"].filter(Boolean).join("/");
    info.push(`A12 ratchet 棘轮（只减不增）n/a（源码缺席：${absent}，不判 PASS）`);
  } else {
    info.push(`A12 ratchet 棘轮（只减不增）${a12Exceeded.length ? "FAIL" : "PASS"}：${a12Readings}`);
  }
  info.push(`A12 基线明细：web btn-id=${a12.webBtnIds.length} 个（${a12.webBtnIds.slice(0, 8).join(",")}…）；android 有事件入口的文件=${Object.keys(a12.androidByFile).length} 个（${Object.entries(a12.androidByFile).map(([name, count]) => `${name}:${count}`).join(",")}）`);

  // ---- A20：同名成对纯函数覆盖率棘轮（只升不降；新加同名函数不补夹具/登记即红） ----
  const cov = intentCoverageReport(root);
  if (!cov.hasRunner || cov.pairs === 0) {
    info.push(`A20 同名成对纯函数覆盖率棘轮 n/a（${!cov.hasRunner ? "缺 web 跨端夹具 runner" : "未抽到同名成对函数"}，不判 PASS）`);
  } else {
    const baseRatio = INTENT_COVERAGE_BASELINE.covered / INTENT_COVERAGE_BASELINE.total;
    const actualRatio = cov.covered / cov.pairs;
    const pct = (value) => `${(value * 100).toFixed(1)}%`;
    const dropped = actualRatio + 1e-12 < baseRatio;
    if (dropped) {
      addFail(
        "A20-coverage-ratchet",
        `同名成对纯函数覆盖率下降：${cov.covered}/${cov.pairs}（${pct(actualRatio)}） < 基线 ${INTENT_COVERAGE_BASELINE.covered}/${INTENT_COVERAGE_BASELINE.total}（${pct(baseRatio)}）；新加同名纯函数须同时补跨端夹具或 INTENT-B 登记`,
      );
    }
    info.push(
      `A20 同名成对纯函数覆盖率棘轮（只升不降）${dropped ? "FAIL" : "PASS"}：${cov.covered}/${cov.pairs}（${pct(actualRatio)}，基线 ${INTENT_COVERAGE_BASELINE.covered}/${INTENT_COVERAGE_BASELINE.total} = ${pct(baseRatio)}）`,
    );
  }

  for (const account of accounts) info.push(`ACCOUNT ${account}`);
  return { fails, skips, info, accounts, rows: bTable.rows };
}

/** 结果 → 退出码（三态只有这一处判定：0/1/77）。 */
export function exitCodeOf(result) {
  if (result.fails.length) return 1;
  if (result.skips.length) return 77;
  return 0;
}

// ---------- 合成树 selftest ----------

function fixtureAMd() {
  const rows = A_INTENT_IDS.map((id) => `| \`${id}\` | 夹具入口 | 夹具意图 | 无 | view | 组内 | \`Ui.kt\` | \`app.js\` |`).join("\n");
  return [
    "# A 级夹具真源（check-behavior-intents --selftest，不是产品文档）",
    "",
    "| id | 入口 / 控件 | 用户意图 | 内容方向 | 层级 | 槽位（edge × align） | android | web |",
    "|---|---|---|---|---|---|---|---|",
    rows,
    "",
    "### 3.1 可用性（纯函数 `collapseRunVisibility`）",
    "### 3.3 回锚判据（纯函数 `collapseRunLanding`）",
    "",
  ].join("\n");
}

const B_FIXTURE_HEADER = [
  "| id | 名称 | 触发 | 可用性/落点纯函数 | 动作 | 可观测结果 | 夹具id | android落点 | web落点 | 备注 |",
  "|---|---|---|---|---|---|---|---|---|---|",
];

function fixtureBMd(rows) {
  return ["# B 级夹具真源（--selftest）", "", ...B_FIXTURE_HEADER, ...rows.map((cells) => `| ${cells.join(" | ")} |`), ""].join("\n");
}

const BASE_B_ROWS = [
  [
    "`B-1`",
    "过程组展开",
    "组头点击",
    "`resolveFoldOpen`；`resolveGroupExpanded`",
    "写折叠覆盖",
    "早期组 open 不翻转",
    "待建",
    "`pi-hub-android/app/src/main/java/dev/pi/hub/Ui.kt:3`",
    "`pi-hub-web/process-group.js:2`",
    "夹具好行",
  ],
  [
    "`B-2`",
    "网页独有快捷键",
    "keydown",
    "`collapseRunVisibility`",
    "切搜索",
    "入口聚焦",
    "待建",
    "无（不做：2026-12-18 夹具示例，安卓不设对应入口）",
    "`pi-hub-web/process-group.js:3`",
    "夹具不做行",
  ],
];

const A17_ANDROID_UI_SNIPPET = [
  "@Composable private fun UiRequestOverlay(req: UiRequest, vm: AppViewModel) {",
  "    val editDraftChange = onEditDraftChange",
  "    val rewindDraftChange = onRewindDraftChange",
  "    val left = uiRequestRemainingMs(req.receivedAt, req.timeoutMs, System.currentTimeMillis())",
  "    if (uiRequestExpired(req.receivedAt, req.timeoutMs, System.currentTimeMillis())) vm.expireUiRequest(req.uiId)",
  "    AlertDialog(",
  "        onDismissRequest = { vm.cancelUiRequest(req) },",
  "        title = {},",
  "        text = { RadioButton(selected = false, onClick = null) },",
  "        confirmButton = { TextButton(onClick = {}) {} },",
  "        dismissButton = {},",
  "    )",
  "}",
].join("\n");

const BASE_FILES = {
  web: {
    "fold-memory.js": "export function resolveFoldOpen() { return true; }\nexport function collapseRunVisibility() { return true; }\n",
    "process-group.js": "// fixture\nconst open = resolveFoldOpen(\"k\", {});\nconst vis = collapseRunVisibility();\n",
    "state.js": "export const $ = (id) => document.getElementById(id);\n",
    "app.js": "export const ok = 1;\n",
    // A16 fixture stubs（真实仓里对应真文件；合成树只放被门检查的最小片段）
    "model-update.js": "const ok = c.source === \"extension\";\n",
    "composer.js": "const items = slashArgumentCandidates(cmd, prefix);\n",
    // A17 fixture stubs（扩展 UI 请求状态机/载荷/倒计时/错误键 + web 409 i18n 键）
    "model-ui-request.js": [
      "export function uiRequestApply(queue, answered, op, uiId) { return { queue, answered }; }",
      "export function uiRequestPayload(method, action, value) {",
      "  if (action === \"cancel\") return { cancelled: true };",
      "  if (action === \"reject\") return { confirmed: false };",
      "  return null;",
      "}",
      "export function uiRequestRemainingMs() { return null; }",
      "export function uiRequestExpired() { return false; }",
      "export function uiRequestErrorKey() { return null; }",
    ].join("\n") + "\n",
    "ui-request.js": [
      "const q = uiRequestApply([], [], \"enqueue\", uiId);",
      "const p = uiRequestPayload(\"confirm\", \"reject\");",
      "const k = uiRequestErrorKey(409, \"unknown_ui_request\");",
      "const r = uiRequestRemainingMs(0, 1000, 0);",
      "const e = uiRequestExpired(0, 1000, 0);",
    ].join("\n") + "\n",
    // A18 fixture stubs（子代理 steer/switch 语义落点 stub；真仓对应 pi-hub-web/subagent.js）
    "subagent.js": [
      "export const SUBAGENT_STEER_CAPABILITY = \"subagent-steer\";",
      "function hasSteerCapability(caps) { return Array.isArray(caps) && caps.some((cap) => cap === SUBAGENT_STEER_CAPABILITY); }",
      "export function steerPlan(input) {",
      "  if (!hasSteerCapability(input?.capabilities)) return { ok: false, reason: \"server_no_steer\" };",
      "  if (input?.steerable === false) return { ok: false, reason: \"not_steerable\" };",
      "  if (!input?.runId) return { ok: false, reason: \"unknown_run\" };",
      "  if (!input?.session) return { ok: false, reason: \"invalid_session\" };",
      "  if (!input?.text) return { ok: false, reason: \"empty_text\" };",
      "  return { ok: true, method: \"POST\", path: `/v1/subagents/${input.runId}/steer`, body: {} };",
      "}",
      "export function steerResultText(status, body) {",
      "  const code = body?.error?.code ?? \"\";",
      "  const key = code ? `${status} ${code}` : String(status);",
      "  const table = { 202: \"subagent.steer.sent\", \"409 not_alive\": \"subagent.steer.notAlive\",",
      "    \"409 not_steerable\": \"subagent.steer.notSteerable\", \"409 server_no_steer\": \"subagent.steer.disabled\",",
      "    \"400 invalid_text\": \"subagent.steer.invalidText\", \"404 unknown_run\": \"subagent.steer.unknownRun\" };",
      "  const hit = table[key];",
      "  return { ok: key === \"202\", clear: key === \"202\", disable: key === \"409 server_no_steer\", code, key: hit || \"subagent.steer.network\", text: hit || \"\" };",
      "}",
      "export function nextSubagentToken(previousToken) { const next = previousToken + 1; return next <= 0 ? 1 : next; }",
      "export function subagentSwitchPlan(input) {",
      "  if (!input?.runId) return { ok: false, reason: \"unknown_run\" };",
      "  if (!Array.isArray(input?.agents) || !input.agents.length) return { ok: false, reason: \"no_subagents\" };",
      "  const row = input.agents.find((a) => a.runId === input.runId);",
      "  if (!row) return { ok: false, reason: \"unknown_run\" };",
      "  if (row.runId === input.currentRunId) return { ok: false, reason: \"already_open\" };",
      "  if (!row.childSessionId) return { ok: false, reason: \"no_child_session\" };",
      "  return { ok: true, childRunId: row.runId, childSessionId: row.childSessionId, cancelPoll: true, bumpGeneration: true, scrollTop: 0, keepParentSession: true };",
      "}",
    ].join("\n") + "\n",
    // A19 fixture stubs（内容编辑草稿：纯函数定义 + 保存/恢复/清理接线 stub）
    "model-drafts.js": [
      "export function draftRecordKey() { return null; }",
      "export function draftSourceHash() { return \"00000000\"; }",
      "export function draftStatus() { return {}; }",
      "export function draftPayloadEncode() { return \"\"; }",
      "export function draftPayloadDecode() { return null; }",
      "export function capDraftEditKeys() { return { kept: [], dropped: [] }; }",
      "export function draftRetentionPlan() { return { kept: [], dropped: [] }; }",
    ].join("\n") + "\n",
    "inline-edit.js": [
      "const key = draftRecordKey(\"s\", \"message-edit\", \"e\");",
      "const saved = loadDraftEdit(key);",
      "const status = draftStatus(saved, null, 0);",
      "const hash = draftSourceHash(\"x\");",
      "saveDraftEdit(key, {});",
      "dropDraftEdit(key);",
    ].join("\n") + "\n",
    "rewind-picker.js": [
      "const drafts = listDraftEdits(\"s\", \"rewind-edit\");",
      "startRewindEdit(null);",
    ].join("\n") + "\n",
    "draft-edits.js": [
      "const cap = capDraftEditKeys(keys);",
      "const raw = encodeDrafts([[recordKey, payloadJson]]);",
    ].join("\n") + "\n",
    "i18n.zh-CN.js": "export const ZH_CN = { \"error.unknown_ui_request\": \"该请求已过期\" };\n",
    "i18n.en.js": "export const EN = { \"error.unknown_ui_request\": \"This request has expired\" };\n",
  },
  android: {
    "ProcessExpand.kt": "internal fun resolveGroupExpanded() = true\n",
    "Ui.kt": "import androidx.compose.runtime.Composable\n@Composable fun Screen() {\n    val e = resolveGroupExpanded()\n    val a = slashCompletionAt()\n    val b = slashArgumentCandidates()\n    val c = slashCandidates()\n    val edit = onEditDraftChange\n    val rewind = onRewindDraftChange\n}\n" + A17_ANDROID_UI_SNIPPET + "\n",
    "Api.kt": "// fixture Api.kt\nval subcommands = c.optJSONArray(\"subcommands\")\nvar draftEdits: Map<String, String> = emptyMap()\n",
    // A19 fixture stubs（内容编辑草稿纯函数/接线/HostPrefs scope）
    "Drafts.kt": [
      "internal fun draftRecordKey(a: String?, b: String?, c: String?): String? = null",
      "internal fun draftSourceHash(text: String?): String = \"00000000\"",
      "internal fun draftStatus(r: Any?, s: Any?, now: Long): Any? = null",
      "internal fun encodeDraftEditRecord(r: Any?): String = \"\"",
      "internal fun parseDraftEditRecord(raw: String?): Any? = null",
      "internal fun capDraftEditKeys(keys: List<String>) = keys",
      "internal fun draftRetentionPlan(records: List<String>) = records",
      "internal fun encodeDraftEdits(m: Map<String, String>): String = \"\"",
      "internal fun decodeDraftEdits(raw: String): Map<String, String> = emptyMap()",
    ].join("\n") + "\n",
    "HostPrefs.kt": "internal val PREF_SCOPE_TABLE = mapOf(\n    \"draftEdits\" to PrefScope.HOST,\n)\n",
    "NativeSlash.kt": "// fixture NativeSlash.kt\nfun slashArgumentCandidates() = cmd?.subcommands\nfun slashCompletionAt() = Unit\n",
    // A17 fixture stubs（队列/载荷/倒计时/错误键纯函数 + ViewModel 调用接线）
    "UiRequestState.kt": [
      "fun uiRequestApply(queue: List<String>, answered: List<String>, op: String, uiId: String) = UiRequestQueueState(queue, answered)",
      "fun uiRequestPayload(method: String, action: String, value: String? = null): Map<String, Any?>? = when (action) {",
      "    \"cancel\" -> mapOf(\"cancelled\" to true)",
      "    \"reject\" -> mapOf(\"confirmed\" to false)",
      "    else -> null",
      "}",
      "fun uiRequestRemainingMs(receivedAt: Long, timeoutMs: Long?, nowMs: Long): Long? = null",
      "fun uiRequestExpired(receivedAt: Long, timeoutMs: Long?, nowMs: Long): Boolean = false",
      "fun uiRequestErrorKey(status: Int, errorCode: String?): String? = null",
    ].join("\n") + "\n",
    // A18 fixture stubs（子代理 steer/switch 语义落点 stub；真仓对应 SubagentRuns.kt）
    "SubagentRuns.kt": [
      "const val SUBAGENT_NO_STEER_REASON = \"server_no_steer\"",
      "const val SUBAGENT_NOT_STEERABLE_REASON = \"not_steerable\"",
      "const val SUBAGENT_UNKNOWN_RUN_REASON = \"unknown_run\"",
      "const val SUBAGENT_INVALID_SESSION_REASON = \"invalid_session\"",
      "const val SUBAGENT_EMPTY_TEXT_REASON = \"empty_text\"",
      "const val SUBAGENT_NO_SUBAGENTS_REASON = \"no_subagents\"",
      "const val SUBAGENT_ALREADY_OPEN_REASON = \"already_open\"",
      "const val SUBAGENT_NO_CHILD_SESSION_REASON = \"no_child_session\"",
      "fun subagentSteerAvailable(caps: List<String>?): Boolean = caps.orEmpty().any { it == \"subagent-steer\" }",
      "fun subagentSteerPlan(capabilities: List<String>?, runId: String?, sessionId: String?, text: String?, steerable: Boolean? = null): SubagentSteerPlan {",
      "    if (!subagentSteerAvailable(capabilities)) return SubagentSteerPlan(ok = false, reason = SUBAGENT_NO_STEER_REASON)",
      "    if (steerable == false) return SubagentSteerPlan(ok = false, reason = SUBAGENT_NOT_STEERABLE_REASON)",
      "    if (runId.isNullOrBlank()) return SubagentSteerPlan(ok = false, reason = SUBAGENT_UNKNOWN_RUN_REASON)",
      "    if (sessionId.isNullOrBlank()) return SubagentSteerPlan(ok = false, reason = SUBAGENT_INVALID_SESSION_REASON)",
      "    if (text.isNullOrBlank()) return SubagentSteerPlan(ok = false, reason = SUBAGENT_EMPTY_TEXT_REASON)",
      "    return SubagentSteerPlan(ok = true, method = \"POST\", path = \"/v1/subagents/$runId/steer\")",
      "}",
      "fun subagentSteerReply(status: Int, errorCode: String? = null): SubagentSteerReply {",
      "    val code = errorCode?.trim().orEmpty()",
      "    val key = if (code.isNotEmpty()) \"$status $code\" else status.toString()",
      "    val hit = when (key) {",
      "        \"202\" -> \"subagent.steer.sent\"",
      "        \"409 not_alive\" -> \"subagent.steer.notAlive\"",
      "        \"409 not_steerable\" -> \"subagent.steer.notSteerable\"",
      "        \"409 server_no_steer\" -> \"subagent.steer.disabled\"",
      "        \"400 invalid_text\" -> \"subagent.steer.invalidText\"",
      "        \"404 unknown_run\" -> \"subagent.steer.unknownRun\"",
      "        else -> null",
      "    }",
      "    val ok = key == \"202\"",
      "    return SubagentSteerReply(text = hit ?: \"\", ok = ok, key = hit ?: \"subagent.steer.network\")",
      "}",
      "fun subagentChildSwitchPlan(runs: List<SubagentRun>, runId: String?, selectedRunId: String?, previousToken: Long): SubagentChildSwitchPlan {",
      "    if (runId.isNullOrEmpty()) return SubagentChildSwitchPlan(ok = false, reason = SUBAGENT_UNKNOWN_RUN_REASON)",
      "    if (runs.isEmpty()) return SubagentChildSwitchPlan(ok = false, reason = SUBAGENT_NO_SUBAGENTS_REASON)",
      "    val row = runs.firstOrNull { it.runId == runId } ?: return SubagentChildSwitchPlan(ok = false, reason = SUBAGENT_UNKNOWN_RUN_REASON)",
      "    if (row.runId == selectedRunId) return SubagentChildSwitchPlan(ok = false, reason = SUBAGENT_ALREADY_OPEN_REASON)",
      "    if (row.childSessionId.isNullOrBlank()) return SubagentChildSwitchPlan(ok = false, reason = SUBAGENT_NO_CHILD_SESSION_REASON)",
      "    return SubagentChildSwitchPlan(ok = true, childSessionId = row.childSessionId, token = nextSubagentToken(previousToken))",
      "}",
      "fun nextSubagentToken(previousToken: Long): Long {",
      "    val next = previousToken + 1L",
      "    return if (next <= 0L) 1L else next",
      "}",
    ].join("\n") + "\n",
    "ViewModel.kt": [
      "// fixture ViewModel.kt",
      "fun confirmUiRequest(req: UiRequest, allow: Boolean) {",
      "    val payload = uiRequestPayload(\"confirm\", if (allow) \"allow\" else \"reject\")",
      "    }",
      "val a = uiRequestApply(emptyList(), emptyList(), \"enqueue\", \"u1\")",
      "val b = uiRequestErrorKey(409, null)",
      "val k = draftRecordKey(\"s\", \"message-edit\", \"e\")",
      "val r = parseDraftEditRecord(\"\")",
      "val p = encodeDraftEditRecord(null)",
      "val st = draftStatus(null, null, 0L)",
      "dropEditDraftsForTarget(k ?: \"\", \"e\")",
      "prefs.draftEdits = emptyMap()",
    ].join("\n") + "\n",
  },
};

function writeFixture(root, { bRows = BASE_B_ROWS, files = {} }) {
  fs.mkdirSync(path.join(root, path.dirname(A_REL)), { recursive: true });
  fs.writeFileSync(path.join(root, A_REL), fixtureAMd());
  fs.mkdirSync(path.join(root, path.dirname(B_REL)), { recursive: true });
  fs.writeFileSync(path.join(root, B_REL), fixtureBMd(bRows));
  const webFiles = { ...BASE_FILES.web, ...(files.web ?? {}) };
  const androidFiles = { ...BASE_FILES.android, ...(files.android ?? {}) };
  const webDir = resolveWebDir(root);
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "package.json"), '{"type":"module"}\n');
  for (const [name, text] of Object.entries(webFiles)) fs.writeFileSync(path.join(webDir, name), text);
  const androidDir = path.join(root, ANDROID_REL);
  fs.mkdirSync(androidDir, { recursive: true });
  for (const [name, text] of Object.entries(androidFiles)) fs.writeFileSync(path.join(androidDir, name), text);
  for (const [name, text] of Object.entries(files.runner ?? {})) {
    const runnerPath = path.join(root, "pi-hub-server", "test", name);
    fs.mkdirSync(path.dirname(runnerPath), { recursive: true });
    fs.writeFileSync(runnerPath, text);
  }
}

const withRow = (row) => [...BASE_B_ROWS.map((cells) => [...cells]), row];
const patchCell = (rows, id, sideIndex, value) => rows.map((cells) => (cells[0] === `\`${id}\`` ? cells.map((cell, index) => (index === sideIndex ? value : cell)) : cells));

/** 10 组坏样本必红 + 5 组好样本必绿（P2-2 逐函数断言 + P2-8 无记账豁免开关 + P2-N4 注释不误判 + A11 定义侧硬化 + A12 棘轮阴控）。 */
export function selftestCases() {
  const uiNoCall = "import androidx.compose.runtime.Composable\n@Composable fun Screen() {\n    val e = true\n}\n";
  // P2-2：同窗两个声明函数（均定义在 android 侧），用于「删单个调用必红」阴控。
  const multiDeclRow = [
    "`B-3`",
    "多函数同窗",
    "点击",
    "`resolveGroupExpanded`；`resolveFoldState`",
    "动作",
    "结果",
    "待建",
    "`pi-hub-android/app/src/main/java/dev/pi/hub/Ui.kt:4`",
    "无（不做：2026-12-18 夹具示例，web 不设对应入口）",
    "夹具多声明行",
  ];
  const multiDeclDefs = { android: { "ProcessExpand.kt": "internal fun resolveGroupExpanded() = true\ninternal fun resolveFoldState() = false\n" } };
  const multiDeclGoodUi = "import androidx.compose.runtime.Composable\n@Composable fun Screen() {\n    val e = resolveGroupExpanded()\n    val f = resolveFoldState()\n    val a = slashCompletionAt()\n    val b = slashArgumentCandidates()\n    val c = slashCandidates()\n}\n" + A17_ANDROID_UI_SNIPPET + "\n";
  const multiDeclBadUi = "import androidx.compose.runtime.Composable\n@Composable fun Screen() {\n    val e = resolveGroupExpanded()\n    val f = false\n}\n";
  // A11 定义侧硬化：带端注解的声明行（真源 = B 表），android 侧两个声明函数。
  const hintedDeclRow = [
    "`B-4`",
    "定义侧硬化样本",
    "点击",
    "`resolveFoldOpen`（web `pi-hub-web/fold-memory.js:1`）；`resolveGroupExpanded`（android `pi-hub-android/app/src/main/java/dev/pi/hub/ProcessExpand.kt:1`）、`resolveFoldState`（android 同文件 `:2`）",
    "动作",
    "结果",
    "待建",
    "`pi-hub-android/app/src/main/java/dev/pi/hub/Ui.kt:4`",
    "`pi-hub-web/process-group.js:2`",
    "夹具定义侧硬化行",
  ];
  const hintedDeclUi = "import androidx.compose.runtime.Composable\n@Composable fun Screen() {\n    val e = resolveGroupExpanded()\n    val f = resolveFoldState()\n    val a = slashCompletionAt()\n    val b = slashArgumentCandidates()\n    val c = slashCandidates()\n}\n" + A17_ANDROID_UI_SNIPPET + "\n";
  const hintedDeclBothDefs = { android: { "ProcessExpand.kt": "internal fun resolveGroupExpanded() = true\ninternal fun resolveFoldState() = false\n", "Ui.kt": hintedDeclUi } };
  // A20 覆盖率棘轮阴控：按基线数字生成与 BASE_FILES 已有成对函数互补的同名函数，
  // covered/total 恰好等于基线；增一对未覆盖函数或删一条夹具登记即跌破。
  const existingCoveragePairs = () => {
    const webNames = new Set();
    for (const text of Object.values(BASE_FILES.web)) {
      for (const m of text.matchAll(/^export function ([A-Za-z_$][\w$]*)/gm)) webNames.add(m[1].toLowerCase());
    }
    const androidNames = new Set();
    for (const text of Object.values(BASE_FILES.android)) {
      for (const m of text.matchAll(/^(?:internal\s+)?fun\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)/gm)) androidNames.add(m[1].toLowerCase());
    }
    const pairs = [...webNames].filter((name) => androidNames.has(name));
    const registered = new Set();
    const md = fixtureBMd(BASE_B_ROWS);
    for (const m of md.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)) registered.add(m[1].toLowerCase());
    return { total: pairs.length, covered: pairs.filter((name) => registered.has(name)).length };
  };
  const coverageFixtureFiles = ({ extraUncoveredPairs = 0, dropRegistrations = 0 } = {}) => {
    const existing = existingCoveragePairs();
    const genTotal = Math.max(0, INTENT_COVERAGE_BASELINE.total - existing.total) + extraUncoveredPairs;
    const genCovered = Math.max(0, INTENT_COVERAGE_BASELINE.covered - existing.covered - dropRegistrations);
    const names = Array.from({ length: genTotal }, (_, i) => `covPair${i}`);
    const webText = names.map((name) => `export function ${name}() { return 0; }`).join("\n") + "\n";
    const androidText = names.map((name) => `internal fun ${name}() = 0`).join("\n") + "\n";
    const imported = names.slice(0, genCovered).join(", ");
    const runnerText = `import { ${imported} } from "../../pi-hub-web/cov-pairs.js";\n`;
    return {
      web: { "cov-pairs.js": webText },
      android: { "CovPairs.kt": androidText },
      runner: { "web-parity-fixtures.mjs": runnerText },
    };
  };
  // A12 棘轮阴控：按基线数字生成超基线 / 低于基线的入口锚点样本。
  const a12AndroidEntries = (count) =>
    Array.from({ length: count }, (_, i) => `val a12Entry${i} = m.onClick = {}`).join("\n") + "\n";
  const a12WebEntries = (count) =>
    Array.from({ length: count }, (_, i) => `document.addEventListener("click", () => ${i});`).join("\n") + "\n";
  return [
    {
      name: "good",
      why: "A11 窗口有调用、A14 无渲染层同名定义、A15 不做格带原因+日期 ⇒ 必绿",
      bRows: BASE_B_ROWS,
      files: {},
      expectRc: 0,
      expectCode: null,
    },
    {
      name: "good-multi-declared-functions",
      why: "同一落点窗口内两个声明函数都出现调用 ⇒ 逐函数断言绿",
      bRows: withRow(multiDeclRow),
      files: { android: { ...multiDeclDefs.android, "Ui.kt": multiDeclGoodUi } },
      expectRc: 0,
      expectCode: null,
    },
    {
      name: "good-comment-fake-defs-ignored",
      why: "注释里的伪定义（android 行注释 `fun resolveFoldOpen(` / web 行注释 `function resolveGroupExpanded(` / 渲染层块注释里 `fun collapseRunVisibility(`）不算定义 ⇒ A11 不误归类、A14 不误红（P2-N4）",
      bRows: BASE_B_ROWS,
      files: {
        android: {
          "ProcessExpand.kt": "internal fun resolveGroupExpanded() = true\n// fun resolveFoldOpen() { 注释里的伪定义，web 侧才有真定义 }\n",
          "Ui.kt": `${BASE_FILES.android["Ui.kt"]}/* 注释里的伪定义（不应被 A14 当渲染层同名定义）\nfun collapseRunVisibility() = false\n*/\n`,
        },
        web: {
          "state.js": "export const $ = (id) => document.getElementById(id);\n// function resolveGroupExpanded() { 注释里的伪定义，android 侧才有真定义 }\n",
        },
      },
      expectRc: 0,
      expectCode: null,
    },
    {
      name: "bad-A11-missing-call",
      why: "B-1 android 落点窗口里没有 resolveGroupExpanded 调用 ⇒ A11 必红",
      bRows: BASE_B_ROWS,
      files: { android: { "Ui.kt": uiNoCall } },
      expectRc: 1,
      expectCode: "A11-missing-call",
    },
    {
      name: "good-declared-definitions-present",
      why: "带端注解的声明函数在各自端都有真实定义且落点窗内有调用 ⇒ 定义侧硬化绿",
      bRows: withRow(hintedDeclRow),
      files: hintedDeclBothDefs,
      expectRc: 0,
      expectCode: null,
    },
    {
      name: "bad-A11-missing-one-of-declared",
      why: "同窗仍留 resolveGroupExpanded 但删掉 resolveFoldState 调用 ⇒ 逐函数断言必红（P2-2/N13）",
      bRows: withRow(multiDeclRow),
      files: { android: { ...multiDeclDefs.android, "Ui.kt": multiDeclBadUi } },
      expectRc: 1,
      expectCode: "A11-missing-call",
    },
    {
      name: "bad-A11-definition-deleted",
      why: "同侧保留 resolveFoldState 定义与两个调用，但删掉 resolveGroupExpanded 的 fun 定义 ⇒ A11 定义侧硬化必红（不再静默从声明集剔除）",
      bRows: withRow(hintedDeclRow),
      files: {
        android: {
          "ProcessExpand.kt": "internal fun resolveFoldState() = false\n",
          "Ui.kt": hintedDeclUi,
        },
      },
      expectRc: 1,
      expectCode: "A11-no-definition",
    },
    {
      name: "bad-A11-definition-commented-out",
      why: "resolveGroupExpanded 的 fun 定义被改成行注释（只剩注释文字）⇒ 剥注释后找不到真实定义 ⇒ A11-no-definition 必红",
      bRows: withRow(hintedDeclRow),
      files: {
        android: {
          "ProcessExpand.kt": "// internal fun resolveGroupExpanded() = true\ninternal fun resolveFoldState() = false\n",
          "Ui.kt": hintedDeclUi,
        },
      },
      expectRc: 1,
      expectCode: "A11-no-definition",
    },
    {
      name: "bad-A14-render-defines-pure",
      why: "Compose 渲染层 Ui.kt 定义 collapseRunVisibility（A 表声明名）⇒ A14 必红",
      bRows: BASE_B_ROWS,
      files: { android: { "Ui.kt": `${BASE_FILES.android["Ui.kt"]}internal fun collapseRunVisibility() = false\n` } },
      expectRc: 1,
      expectCode: "A14-render-defines-pure",
    },
    {
      name: "bad-A15-notdo-missing-reason-date",
      why: "B-2 android 不做格只有「无（不做）」缺原因与日期 ⇒ A15 必红",
      bRows: patchCell(BASE_B_ROWS, "B-2", 7, "无（不做）"),
      files: {},
      expectRc: 1,
      expectCode: "A15-notdo-missing",
    },
    {
      name: "bad-A15-marker-on-notdo-side",
      why: "B-2 android 登记不做，但 android 源码出现 // intent:B-2 标记 ⇒ A15 必红",
      bRows: BASE_B_ROWS,
      files: { android: { "Ui.kt": `${BASE_FILES.android["Ui.kt"]}// intent:B-2\n` } },
      expectRc: 1,
      expectCode: "A15-marker",
    },
    {
      name: "bad-unabstracted",
      why: "B-1 web 落点标未抽象/待抽 ⇒ 默认必红（不假绿，无记账豁免开关）",
      bRows: patchCell(BASE_B_ROWS, "B-1", 8, "未抽象/待抽（内联在 `pi-hub-web/process-group.js:2`）"),
      files: {},
      expectRc: 1,
      expectCode: "unabstracted",
    },
    {
      name: "bad-A12-ratchet-android-exceeded",
      why: `android 入口锚点=${A12_ENTRY_BASELINE.androidEntries + 1} > 冻结基线 ${A12_ENTRY_BASELINE.androidEntries} ⇒ A12 棘轮必红`,
      bRows: BASE_B_ROWS,
      files: { android: { "Extra.kt": a12AndroidEntries(A12_ENTRY_BASELINE.androidEntries + 1) } },
      expectRc: 1,
      expectCode: "A12-ratchet",
    },
    {
      name: "bad-A12-ratchet-web-exceeded",
      why: `web 入口锚点=${A12_ENTRY_BASELINE.webEntries + 1} > 冻结基线 ${A12_ENTRY_BASELINE.webEntries} ⇒ A12 棘轮必红`,
      bRows: BASE_B_ROWS,
      files: { web: { "extra.js": a12WebEntries(A12_ENTRY_BASELINE.webEntries + 1) } },
      expectRc: 1,
      expectCode: "A12-ratchet",
    },
    {
      name: "bad-A16-slash-missing-subcommands",
      why: "android Api.kt 不再解析 /v1/commands 的 subcommands ⇒ A16-slash-parity 必红（防回归）",
      bRows: BASE_B_ROWS,
      files: { android: { "Api.kt": "// subcommands 消费被删\n" } },
      expectRc: 1,
      expectCode: "A16-slash-parity",
    },
    {
      name: "bad-A16-slash-missing-completion-wire",
      why: "android Ui.kt 删掉 slashArgumentCandidates 落点（只剩命令名候选）⇒ A16-slash-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        android: {
          "Ui.kt": "import androidx.compose.runtime.Composable\n@Composable fun Screen() {\n    val e = resolveGroupExpanded()\n    val a = slashCompletionAt()\n    val c = slashCandidates()\n}\n",
        },
      },
      expectRc: 1,
      expectCode: "A16-slash-parity",
    },
    {
      name: "bad-A16-slash-web-extension-branch",
      why: "web canonical model-update.js 丢掉 source === extension 分支 ⇒ A16-slash-parity 必红",
      bRows: BASE_B_ROWS,
      files: { web: { "model-update.js": "const ok = c.source === \"builtin\";\n" } },
      expectRc: 1,
      expectCode: "A16-slash-parity",
    },
    {
      name: "bad-A18-subagent-android-old-reason",
      why: "android SubagentRuns.kt 回退旧 reason 词表（unknown_run → bad_run_id）⇒ A18-subagent-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        android: {
          "SubagentRuns.kt": BASE_FILES.android["SubagentRuns.kt"].replace(
            'const val SUBAGENT_UNKNOWN_RUN_REASON = "unknown_run"',
            'const val SUBAGENT_UNKNOWN_RUN_REASON = "bad_run_id"',
          ),
        },
      },
      expectRc: 1,
      expectCode: "A18-subagent-parity",
    },
    {
      name: "bad-A18-subagent-android-success-criterion",
      why: "android subagentSteerReply 回退 200..299 成功判据 ⇒ A18-subagent-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        android: {
          "SubagentRuns.kt": BASE_FILES.android["SubagentRuns.kt"].replace(
            'val ok = key == "202"',
            'val ok = status in 200..299',
          ),
        },
      },
      expectRc: 1,
      expectCode: "A18-subagent-parity",
    },
    {
      name: "bad-A18-subagent-web-key-table-missing",
      why: "web steerResultText 键表删掉 409 not_alive ⇒ A18-subagent-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        web: {
          "subagent.js": BASE_FILES.web["subagent.js"].replace('\"409 not_alive\": \"subagent.steer.notAlive\",', ""),
        },
      },
      expectRc: 1,
      expectCode: "A18-subagent-parity",
    },
    {
      name: "bad-A18-subagent-web-next-token-missing",
      why: "web 删掉 nextSubagentToken 导出（世代号纯函数缺位）⇒ A18-subagent-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        web: {
          "subagent.js": BASE_FILES.web["subagent.js"].replace("export function nextSubagentToken(previousToken) { const next = previousToken + 1; return next <= 0 ? 1 : next; }\n", ""),
        },
      },
      expectRc: 1,
      expectCode: "A18-subagent-parity",
    },
    {
      name: "bad-A19-web-missing-save-branch",
      why: "web inline-edit.js 删掉保存分支（saveDraftEdit）⇒ A19-edit-draft-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        web: {
          "inline-edit.js": BASE_FILES.web["inline-edit.js"].replace("saveDraftEdit(key, {});\n", ""),
        },
      },
      expectRc: 1,
      expectCode: "A19-edit-draft-parity",
    },
    {
      name: "bad-A19-web-missing-restore-branch",
      why: "web inline-edit.js 删掉恢复分支（loadDraftEdit）⇒ A19-edit-draft-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        web: {
          "inline-edit.js": BASE_FILES.web["inline-edit.js"].replace("const saved = loadDraftEdit(key);\n", ""),
        },
      },
      expectRc: 1,
      expectCode: "A19-edit-draft-parity",
    },
    {
      name: "bad-A19-web-missing-cleanup-branch",
      why: "web inline-edit.js 删掉清理分支（dropDraftEdit）⇒ A19-edit-draft-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        web: {
          "inline-edit.js": BASE_FILES.web["inline-edit.js"].replace("dropDraftEdit(key);\n", ""),
        },
      },
      expectRc: 1,
      expectCode: "A19-edit-draft-parity",
    },
    {
      name: "bad-A19-android-missing-host-scope",
      why: "android HostPrefs.kt 漏登 draftEdits=HOST scope ⇒ A19-edit-draft-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        android: {
          "HostPrefs.kt": "internal val PREF_SCOPE_TABLE = mapOf(\n)\n",
        },
      },
      expectRc: 1,
      expectCode: "A19-edit-draft-parity",
    },
    {
      name: "bad-A17-ui-request-model-missing",
      why: "web model-ui-request.js 被删掉导出（只剩注释）⇒ A17-ui-request-parity 必红",
      bRows: BASE_B_ROWS,
      files: { web: { "model-ui-request.js": "// 导出被删\n" } },
      expectRc: 1,
      expectCode: "A17-ui-request-parity",
    },
    {
      name: "bad-A17-confirm-reject-cancelled",
      why: "android confirmUiRequest 拒绝分支改回发 cancelled ⇒ A17-confirm-reject-cancelled 必红",
      bRows: BASE_B_ROWS,
      files: {
        android: {
          "ViewModel.kt": [
            "// fixture ViewModel.kt",
            "fun confirmUiRequest(req: UiRequest, allow: Boolean) {",
            "    val payload = uiRequestPayload(\"confirm\", \"cancelled\")",
            "    }",
            "val a = uiRequestApply(emptyList(), emptyList(), \"enqueue\", \"u1\")",
            "val b = uiRequestErrorKey(409, null)",
          ].join("\n") + "\n",
        },
      },
      expectRc: 1,
      expectCode: "A17-confirm-reject-cancelled",
    },
    {
      name: "bad-A17-android-custom-scrim",
      why: "Ui.kt 的 UiRequestOverlay 恢复自绘 Box 全屏遮罩（fillMaxSize + 0.42f scrim）⇒ A17-android-scrim 必红",
      bRows: BASE_B_ROWS,
      files: {
        android: {
          "Ui.kt":
            "import androidx.compose.runtime.Composable\n@Composable fun Screen() {\n    val e = resolveGroupExpanded()\n    val a = slashCompletionAt()\n    val b = slashArgumentCandidates()\n    val c = slashCandidates()\n}\n" +
            "@Composable private fun UiRequestOverlay(req: UiRequest, vm: AppViewModel) {\n" +
            "    Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.42f)))\n" +
            "    AlertDialog(onDismissRequest = {}, title = {}, text = { RadioButton(selected = false, onClick = null) }, confirmButton = { TextButton(onClick = {}) {} }, dismissButton = {})\n" +
            "}\n",
        },
      },
      expectRc: 1,
      expectCode: "A17-android-scrim",
    },
    {
      name: "bad-A17-web-timer-wire-missing",
      why: "web ui-request.js 删掉倒计时纯函数接线（uiRequestRemainingMs/uiRequestExpired）⇒ A17-ui-request-parity 必红",
      bRows: BASE_B_ROWS,
      files: {
        web: {
          "ui-request.js":
            "const q = uiRequestApply([], [], \"enqueue\", uiId);\n" +
            "const p = uiRequestPayload(\"confirm\", \"reject\");\n" +
            "const k = uiRequestErrorKey(409, \"unknown_ui_request\");\n",
        },
      },
      expectRc: 1,
      expectCode: "A17-ui-request-parity",
    },
    {
      name: "good-A12-ratchet-under-baseline",
      why: `android/web 入口锚点都低于冻结基线（10/10，基线 ${A12_ENTRY_BASELINE.androidEntries}/${A12_ENTRY_BASELINE.webEntries}）⇒ A12 棘轮绿`,
      bRows: BASE_B_ROWS,
      files: {
        android: { "Extra.kt": a12AndroidEntries(10) },
        web: { "extra.js": a12WebEntries(10) },
      },
      expectRc: 0,
      expectCode: null,
    },
    {
      name: "good-A20-coverage-ratchet-at-baseline",
      why: `同名成对纯函数覆盖恰好等于冻结基线（${INTENT_COVERAGE_BASELINE.covered}/${INTENT_COVERAGE_BASELINE.total}）⇒ A20 棘轮绿`,
      bRows: BASE_B_ROWS,
      files: coverageFixtureFiles(),
      expectRc: 0,
      expectCode: null,
    },
    {
      name: "bad-A20-coverage-new-uncovered-pair",
      why: "新加一对同名纯函数但不补夹具/INTENT-B 登记 ⇒ 覆盖率比例下降 ⇒ A20 必红",
      bRows: BASE_B_ROWS,
      files: coverageFixtureFiles({ extraUncoveredPairs: 1 }),
      expectRc: 1,
      expectCode: "A20-coverage-ratchet",
    },
    {
      name: "bad-A20-coverage-missing-fixture-registration",
      why: "删一条夹具登记（少 import 一个已覆盖函数）⇒ 覆盖率比例下降 ⇒ A20 必红",
      bRows: BASE_B_ROWS,
      files: coverageFixtureFiles({ dropRegistrations: 1 }),
      expectRc: 1,
      expectCode: "A20-coverage-ratchet",
    },
  ];
}

export function selftest() {
  const tmpBase = process.env.TMPDIR || "/tmp";
  const tmp = fs.mkdtempSync(path.join(tmpBase, "pi-hub-behavior-intents-"));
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
      if (!ok) bad += 1;
      console.log(
        `[selftest] ${ok ? "PASS" : "FAIL"} ${testCase.name}：rc=${rc}（期望 ${testCase.expectRc}）`
          + `${testCase.expectCode ? `，期望红在 ${testCase.expectCode}` : ""}，实际 ${hitCodes.join(",") || "无"}`
          + `，ACCOUNT=${result.accounts.length} —— ${testCase.why}`,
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
  console.log(`[selftest] PASS（${cases.length} 组样本全部落在预期退出码：${badCount} 组坏样本红、${cases.length - badCount} 组好样本绿）`);
  return true;
}

// ---------- 命令行 ----------

function main(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log("用法：node scripts/check-behavior-intents.mjs [--root <suite 根>] [--selftest]");
    return 0;
  }
  const rootIndex = argv.indexOf("--root");
  if (rootIndex >= 0 && !argv[rootIndex + 1]) {
    console.error("[behavior] 用法错：--root 需要目录参数");
    return 2;
  }
  const allowed = ["--root", "--selftest"];
  const unknown = argv.filter((arg, index) => arg.startsWith("--") && !allowed.includes(arg) && !(rootIndex >= 0 && index === rootIndex + 1));
  if (unknown.length) {
    console.error(`[behavior] 用法错：无法识别的参数 ${unknown.join(" ")}`);
    return 2;
  }
  if (argv.includes("--selftest")) return selftest() ? 0 : 1;

  const root = path.resolve(rootIndex >= 0 ? argv[rootIndex + 1] : path.resolve(HUB, ".."));
  const result = runCheck(root);
  for (const line of result.info) console.log(`[behavior] INFO ${line}`);
  for (const skip of result.skips) console.log(`[behavior] SKIP ${skip}`);
  for (const failure of result.fails) console.log(`[behavior] FAIL ${failure.code}: ${failure.detail}`);
  const rc = exitCodeOf(result);
  const verdict = rc === 0 ? "PASS" : rc === 77 ? "SKIP（未全跑：SKIP 不是 PASS）" : "FAIL";
  console.log(`[behavior] ${verdict} root=${root} B行=${result.rows.length} FAIL=${result.fails.length} SKIP=${result.skips.length} ACCOUNT=${result.accounts.length}`);
  return rc;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  process.exit(main(process.argv.slice(2)));
}
