// 多选（D11，dispatch-r14 W-MULTI）的纯函数面：分享 markdown 格式 + 轮次归并 + 当前组全选。
// 与安卓同口径（真值端=安卓）：
//   - `shareLineFor(msg)` 与 `ViewModel.kt#shareLineFor` 逐字同源（`**你**: …` / `**pi**: …` / `- 工具: …`）；
//   - `buildSessionShareMarkdown(entries)` 与 `ViewModel.kt#shareSelectedSessions` 拼装口径一致
//     （`# pi-hub 会话导出` + 每会话 `## 标题` / 工作区 / 会话ID / 最近更新 + 消息行）；
//   - `buildTurnShareMarkdown(title, items, keys)` 与 `ViewModel.kt#buildTurnShareMarkdown` 一致
//     （`# <标题> 摘录` + 按原顺序逐轮逐行、每行后跟空行）；
//   - 轮次 key = 该轮首条消息的身份（web：历史消息用 `entryId`，live 用 `key`；comparable 仅限同会话内）。
// 不碰 DOM：副作用（拉历史 / 弹预览 / 改 state）在 `selection.js`。

import { hasTurnUsage, normalizeWorkspacePath, orderBlocks } from "./model.js";
import { t } from "./i18n.js";

/**
 * 分享标题清洗（对齐安卓 `shareHeadingTitle`）：trim → 取首行 → 去掉前导 `#` 及空白；
 * 空白返回空串（调用方沿用 `turnShareTitle` 等默认回退）。
 */
export function shareHeadingTitle(raw) {
  const first = String(raw ?? "").trim().split(/\r?\n/)[0] ?? "";
  return first.replace(/^[#\s]+/, "").trim();
}

/**
 * 工具调用参数 → 分享行摘要（对齐安卓 `shareToolSummary`）：
 * 兼容字符串与对象（对象优先取 `command` 字段字符串，否则 `JSON.stringify`）；
 * 取第一个非空行、折叠空白、超过 `maxChars`（默认 80）截断加 `…`；空/坏值返回 null。
 */
export function shareToolSummary(args, maxChars = 80) {
  let raw = "";
  if (typeof args === "string") raw = args;
  else if (args && typeof args === "object") {
    if (typeof args.command === "string") raw = args.command;
    else {
      try {
        raw = JSON.stringify(args) ?? "";
      } catch {
        return null;
      }
    }
  } else return null;
  const first = String(raw).split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
  if (!first) return null;
  const collapsed = first.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 80;
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

/** 单条消息 → 分享里的一行 markdown（工具调用折叠成一行，其他角色跳过）——对齐安卓 `shareLineFor`。 */
export function shareLineFor(msg) {
  const role = msg?.role;
  if (role === "user") {
    const text = String(msg.text ?? "").trim();
    return text ? t("selection.shareLineUser", { text }) : null;
  }
  if (role === "assistant") {
    const text = String(msg.text ?? "").trim();
    return text ? `**pi**: ${text}` : null;
  }
  if (role === "tool") {
    const name = String(msg.toolName ?? "").trim() || "tool";
    const summary = shareToolSummary(msg.toolArgs) ?? shareToolSummary(msg.args);
    return summary
      ? t("selection.shareLineToolSummary", { name, summary })
      : t("selection.shareLineTool", { name });
  }
  return null;
}

/**
 * 原始 `/history` 消息 → 分享行（对齐安卓 `parseHistoryMessages` + `shareLineFor` 的合成结果）：
 * assistant 的 `blocks[]`（缺省按旧字段 text/toolCalls）里，text 累计成一条 `**pi**: …`，
 * 每个 toolCall 先 flush 正文再出一行 `- 工具: <name>`；`toolResult` 不单独出（安卓并入工具卡 / 无宿主时跳过）。
 */
export function shareLinesForRawMessage(msg) {
  const role = msg?.role;
  if (role === "user" || role === "tool") {
    const line = shareLineFor(msg);
    return line ? [line] : [];
  }
  if (role !== "assistant") return [];
  const blocks = Array.isArray(msg?.blocks) && msg.blocks.length
    ? msg.blocks
    : [
        ...(msg?.text ? [{ type: "text", text: msg.text }] : []),
        ...(msg?.toolCalls ?? []).map((call) => ({ type: "toolCall", name: call?.name, args: call?.args })),
      ];
  const out = [];
  const parts = [];
  const flush = () => {
    const line = shareLineFor({ role: "assistant", text: parts.join("\n") });
    if (line) out.push(line);
    parts.length = 0;
  };
  for (const block of blocks) {
    if (block?.type === "text") {
      const text = String(block.text ?? "").trim();
      if (text) parts.push(text);
    } else if (block?.type === "toolCall") {
      flush();
      out.push(shareLineFor({ role: "tool", toolName: block.name, args: block.args }));
    }
  }
  flush();
  return out;
}

/**
 * 渲染项（`state.items` 的一条）→ 分享行：用户/助手正文 + 助手块里的工具调用（与原始消息同一顺序口径）。
 * 轮次分享走渲染项（选中态挂在 `state.items` 上），因此这里与 `shareLinesForRawMessage` 必须同形。
 */
export function shareLinesForItem(item) {
  const role = item?.role;
  if (role === "user" && item?.messageType !== "custom_message") {
    const line = shareLineFor(item);
    return line ? [line] : [];
  }
  if (role !== "assistant") return [];
  const out = [];
  const parts = [];
  const flush = () => {
    const line = shareLineFor({ role: "assistant", text: parts.join("\n") });
    if (line) out.push(line);
    parts.length = 0;
  };
  for (const block of orderBlocks(item.blocks ?? [])) {
    if (block?.kind === "text") {
      const text = String(block.text ?? "").trim();
      if (text) parts.push(text);
    } else if (block?.kind === "toolCall") {
      flush();
      out.push(shareLineFor({ role: "tool", toolName: block?.tool?.name, toolArgs: block?.tool?.args ?? block?.args }));
    }
  }
  flush();
  return out;
}

/** 轮次分享标题：当前会话标题（空白回退「会话」，对齐安卓 `st.currentTitle.ifBlank { "会话" }`）。 */
export function turnShareTitle(rawTitle) {
  const title = String(rawTitle ?? "").trim();
  return title || t("selection.defaultTurnTitle");
}

/** 会话分享标题：对齐安卓 `SessionItem.title` 的回退链（name → preview → 新会话，首行去空白、40 字省略）。 */
export function sessionShareTitle(row) {
  for (const raw of [row?.name, row?.preview]) {
    const first = String(raw ?? "").split(/\r?\n/)[0].trim();
    if (first) return first.length > 40 ? `${first.slice(0, 40)}…` : first;
  }
  return t("selection.defaultSessionTitle");
}

/**
 * 单轮分享 markdown（B-26 / U12=A；跨端夹具 `share-turn-*`）：
 * 与多选轮次分享逐字同格式（复用 `shareLinesForItem`：`**你**: …` / `**pi**: …` / `- 工具: …`），
 * 只导本轮（单条 item 及其块内工具调用），无正文/空轮返回 `""`。
 * 出口（下载/预览）由渲染层决定（web `dialogs.js` 下载文件；安卓 ACTION_SEND）。
 * @param {any} item `state.items` 的一条渲染项
 * @returns {string}
 */
export function shareTurnMarkdown(item) {
  if (!item) return "";
  // 渲染项带 blocks 时走 shareLinesForItem（正文 + 块内工具调用，与多选分享同序）；
  // 夹具/裸消息（只有 role+text）则直接按 shareLineFor 出一行。
  const hasBlocks = Array.isArray(item.blocks) && item.blocks.length > 0;
  if (hasBlocks) return shareLinesForItem(item).join("\n");
  return shareLineFor(item) ?? "";
}

/**
 * 轮次级分享 markdown（对齐安卓 `buildTurnShareMarkdown`）：
 * `# <标题> 摘录\n\n` + 按原顺序输出选中轮的每一行，每行后跟一个空行。
 * @param {string} title 标题（调用方先过 `turnShareTitle`）
 * @param {Array<any>} items `state.items`
 * @param {Set<string>|string[]} selectedTurnKeys 选中的轮 key 集合
 */
export function buildTurnShareMarkdown(title, items, selectedTurnKeys) {
  const keys = selectedTurnKeys instanceof Set ? selectedTurnKeys : new Set(selectedTurnKeys ?? []);
  let out = `${t("selection.turnShareHeader", { title: shareHeadingTitle(title) })}\n\n`;
  for (const turn of buildTurns(items)) {
    if (!keys.has(turn.key)) continue;
    for (const item of turn.items) {
      for (const line of shareLinesForItem(item)) out += `${line}\n\n`;
    }
  }
  return out;
}

/**
 * 会话级批量分享 markdown（对齐安卓 `shareSelectedSessions`）：
 * 每个选中会话一节（标题 / 工作区 / 会话ID / 最近更新 + `/history` 前 40 条的消息行；单会话失败只记一行）。
 * @param {Array<{id:string,title:string,cwd?:string,updatedAt?:string,messages:Array<any>|null,error?:string}>} entries
 */
export function buildSessionShareMarkdown(entries) {
  let out = `${t("selection.sessionShareHeader")}\n\n`;
  for (const entry of entries ?? []) {
    const cwd = String(entry?.cwd ?? "").trim();
    const updatedAt = String(entry?.updatedAt ?? "").trim();
    out += `## ${entry?.title ?? ""}\n`;
    const unrecorded = t("selection.unrecorded");
    out += `${t("selection.shareCwd", { cwd: cwd || unrecorded })}\n`;
    out += `${t("selection.shareSessionId", { id: entry?.id ?? "" })}\n`;
    out += `${t("selection.shareUpdatedAt", { updatedAt: updatedAt || unrecorded })}\n\n`;
    if (entry?.messages == null) {
      const reason = String(entry?.error ?? "").trim() || t("selection.unknownError");
      out += `${t("selection.shareReadFailed", { reason })}\n\n`;
      continue;
    }
    for (const msg of entry.messages) {
      for (const line of shareLinesForRawMessage(msg)) out += `${line}\n\n`;
    }
  }
  return out;
}

/** 单条消息的身份（回溯首页/重排后仍稳定）：`entryId` 优先（历史），其次 live `key`，兜底窗口下标。 */
export function itemIdentity(item, index = 0) {
  const entryId = typeof item?.entryId === "string" && item.entryId ? item.entryId : "";
  if (entryId) return entryId;
  if (typeof item?.key === "string" && item.key) return item.key;
  return `i:${index}`;
}

/**
 * 渲染项按轮归并（对齐安卓 `buildTurns`）：user 起新轮，其余并入当前轮；会话首条不是 user 也自成一 轮。
 * @returns {Array<{key:string, items:Array<any>}>}
 */
export function buildTurns(items) {
  const list = Array.isArray(items) ? items : [];
  const turns = [];
  let current = null;
  list.forEach((item, index) => {
    if ((item?.role === "user" && item.messageType !== "custom_message") || !current) {
      current = { key: itemIdentity(item, index), items: [item] };
      turns.push(current);
    } else {
      current.items.push(item);
    }
  });
  return turns;
}

/** 只读选中轮的已定稿请求；分页从轮中间开始时不冒充完整的一轮。 */
export function turnUsageDetail(item, items, hasOlder) {
  const turn = buildTurns(items).find((group) => group.items.includes(item));
  const calls = (turn?.items ?? [item]).filter(hasTurnUsage);
  if (!calls.length) return null;
  const partial = Boolean((hasOlder && (turn?.items[0]?.role !== "user" || turn?.items[0]?.messageType === "custom_message")) || turn?.items.some(it => it.usageTruncated));
  return { calls, partial };
}

/** 这条消息所属轮的 key：往前找最近的 user（没有 user 的会话首轮取首条身份）。找不到返回 null。 */
export function turnKeyOfItem(item, items) {
  if (!item) return null;
  const list = Array.isArray(items) ? items : [];
  let index = list.indexOf(item);
  if (index < 0) {
    const identity = itemIdentity(item, -1);
    index = list.findIndex((it, i) => it === item || itemIdentity(it, i) === identity);
  }
  if (index < 0) return null;
  for (let i = index; i >= 0; i -= 1) {
    if (list[i]?.role === "user" && list[i]?.messageType !== "custom_message") return itemIdentity(list[i], i);
  }
  return itemIdentity(list[0], 0);
}

/** 当前组全选范围：`rows` 里归一化 cwd 等于 `cwd` 的会话 id（顺序保持原列表序）。 */
export function sessionIdsInGroup(rows, cwd) {
  const target = normalizeWorkspacePath(cwd);
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.id) continue;
    if (normalizeWorkspacePath(row?.cwd) === target) out.push(row.id);
  }
  return out;
}

/** 分享 markdown 的下载文件名：`pi-hub-<yyyyMMdd-HHmmss>.md`（对齐安卓 `writeShareMarkdown` 的命名）。 */
export function shareFileMarkdownName(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `pi-hub-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.md`;
}
