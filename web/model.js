// 网页端的纯数据层：历史消息 → 渲染项、工具卡状态文案、时长格式。
// 不碰 DOM，所以能在 node 里直接 import 单测（`test/web-model.mjs`）；渲染与事件处理留在 app.js。
"use strict";

/** 毫秒 → 人读时长（`320ms` / `2.4s` / `1m05s`），历史回放与流式同一套口径。 */
export function formatDuration(ms) {
  if (ms === null || ms === undefined || ms === "") return "";
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return "";
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(1)}s`;
  const minutes = Math.floor(v / 60_000);
  const seconds = Math.round((v % 60_000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

/**
 * 推理强度的中文标签（`off` → 关 …）。`#thinking-select` 的 option **value 仍是原始 level**，
 * 只换 label，否则 `POST /v1/sessions/:id/thinking` 会收到中文串。
 */
const THINKING_LEVEL_LABELS = {
  off: "关",
  minimal: "极简",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
};

export function thinkingLevelLabel(level) {
  const raw = String(level ?? "");
  return THINKING_LEVEL_LABELS[raw.trim().toLowerCase()] ?? raw;
}

/** 工具卡右侧状态文案：耗时一律带上（只有「完成」看不出这条命令跑了多久）。 */
export function toolStateText(tool, now = Date.now()) {
  const took = formatDuration(tool.durationMs);
  if (tool.isError) return took ? `失败 · ${took}` : "失败";
  if (tool.state === "done") return took ? `完成 · ${took}` : "完成";
  if (tool.state === "running") {
    const elapsed = tool.startedAt ? formatDuration(now - tool.startedAt) : "";
    return elapsed ? `运行中… ${elapsed}` : "运行中…";
  }
  return "排队中";
}

/**
 * 会话标题：`name` → `cwd` 的目录名 → 短 id（8 字符）。
 * 以前直接拿 `sessionId` 当标题，顶栏整行就是一条 UUID（用户截图实测）；完整值放 title 属性。
 */
export function sessionTitle(session, fallbackId = "") {
  const name = String(session?.name ?? "").trim();
  if (name) return name;
  const cwd = String(session?.cwd ?? "").replace(/[/\\]+$/, "");
  const base = cwd.split(/[/\\]/).pop()?.trim();
  if (base) return base;
  const id = String(session?.sessionId ?? fallbackId ?? "");
  return id ? id.slice(0, 8) : "pi hub";
}

/**
 * 上下文窗口 → `1M` / `200k`（每轮用量行里 `216.2k/1M` 的分母）。
 * 与 `formatTokens` 的 `1.00M` 不同：窗口是档位（1M / 200k），不是测量值。
 */
export function formatContextWindow(n) {
  const v = Number(n) || 0;
  if (v <= 0) return "";
  if (v >= 1_000_000) {
    const m = v / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (v >= 1000) {
    const k = v / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return String(v);
}

/**
 * 每轮用量行里的耗时：一律秒（`3.7s` / `0.3s` / `1m05s`）。
 * 与 `formatDuration` 的唯一区别是**短轮次也归一到秒**（用户口径：整行只出现一种时间单位）。
 */
export function formatTurnSeconds(ms) {
  // null/undefined/空串 = 没这个数据（`Number(null)` 是 0，不先挡掉就会每轮都画一个假的 `0.0s`）
  if (ms === null || ms === undefined || ms === "") return "";
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return "";
  if (v < 60_000) return `${(v / 1000).toFixed(1)}s`;
  return formatDuration(v);
}

/**
 * token 数 → `1.60M` / `160.0k` / `980`（脚注与历史回放同一套口径）。
 * M 两位是安卓 `Stats.kt` 的口径（`1.00M / 28.39M`）：同一会话换端看数字不能变。
 */
export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

/**
 * 底部用量脚注：同一条信息只出现一次，合成一行（W1-b）。
 * 宽屏 `上下文 16% · 160.0k/1.00M · 速率 100.3 tok/s · 缓存命中 98.2% · $1.235`；
 * 窄屏（<420px，CSS 切）只留 `16% · $1.23`。
 * 四舍五入口径对齐安卓（速率/命中率 1 位、M 两位、成本 3 位），字段名对齐「速率 / 缓存命中」。
 * 字段缺失就整段不画，不编数字；`tokensPerSecond`/`cacheHitRate` 为 null 一律跳过。
 */
export function usageLines(stats, usage) {
  const parts = [];
  const narrow = [];
  const ctx = stats?.contextUsage ?? null;
  if (ctx && Number.isFinite(ctx.percent)) {
    const pct = `${Math.round(ctx.percent)}%`;
    parts.push(`上下文 ${pct}`);
    narrow.push(pct);
    if (Number.isFinite(ctx.tokens)) {
      const window = Number.isFinite(ctx.contextWindow) ? `/${formatTokens(ctx.contextWindow)}` : "";
      parts.push(`${formatTokens(ctx.tokens)}${window}`);
    }
  } else if (usage?.totalTokens) {
    parts.push(`本机累计 ${formatTokens(usage.totalTokens)} tokens`);
  }
  const rate = stats?.tokensPerSecond;
  if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) parts.push(`速率 ${rate.toFixed(1)} tok/s`);
  const hit = stats?.cacheHitRate;
  if (typeof hit === "number" && Number.isFinite(hit)) parts.push(`缓存命中 ${(hit * 100).toFixed(1)}%`);
  const cost = stats?.cost ?? usage?.cost ?? null;
  if (typeof cost === "number" && cost > 0) {
    parts.push(`$${cost.toFixed(3)}`);
    narrow.push(`$${cost.toFixed(2)}`);
  }
  return { full: parts.join(" · "), narrow: narrow.join(" · ") };
}

/** 参数文本：单键 `command` 直接给命令本体，其余按 JSON 缩进（bash 展开后第一眼就是命令）。 */
export function toolInputText(tool) {
  const args = tool.args;
  if (args === undefined || args === null) return "";
  if (typeof args === "string") return args;
  if (typeof args === "object") {
    const keys = Object.keys(args);
    if (keys.length === 1 && typeof args.command === "string") return args.command;
    try {
      return JSON.stringify(args, null, 2);
    } catch {
      return String(args);
    }
  }
  return String(args);
}

/** option value 里的模型 id：`provider/id` 取最后一个 `/` 之后（provider 本身带点，不能按第一个切）。 */
export function modelIdPart(value) {
  const s = String(value ?? "");
  const slash = s.lastIndexOf("/");
  return slash === -1 ? s : s.slice(slash + 1);
}

/**
 * 会话模型 → 候选 option value。
 * `/v1/sessions` 的历史行给的是裸 id（`ustc-dsf`，来自 `model_change.modelId`），
 * live 快照给 `{provider,id}` 对象；而 `#model-select` 的 value 是 `provider/id`。
 * 所以裸 id 只能靠 id 部分匹配，这里把两种形态拉平成候选列表（精确值在前）。
 */
export function modelValueCandidates(model) {
  if (model && typeof model === "object") {
    const out = [];
    if (model.provider && model.id) out.push(`${model.provider}/${model.id}`);
    if (model.id) out.push(String(model.id));
    return out;
  }
  const raw = String(model ?? "");
  return raw ? [raw] : [];
}

/**
 * 在 option value 列表里挑出会话模型对应的那个：先精确匹配，再按 id 部分匹配。
 * 都匹配不上返回 null —— 调用方据此画「当前模型不在列表」的项，而不是停在「模型…」占位。
 */
export function matchModelValue(values, model) {
  const candidates = modelValueCandidates(model);
  if (!candidates.length) return null;
  const list = [...(values ?? [])];
  for (const candidate of candidates) if (list.includes(candidate)) return candidate;
  const wanted = candidates.map(modelIdPart);
  for (const value of list) if (wanted.includes(modelIdPart(value))) return value;
  return null;
}

/**
 * 块序的稳定排序：`index`（`content[]` 下标）升序，同 `index` 按 `seq`（到达序）升序。
 * 返回新数组 —— 调用方拿它决定 DOM 顺序，不能动原数组（重排要可反复执行）。
 * @template {{index?:number, seq?:number}} T
 * @param {T[]} blocks
 * @returns {T[]}
 */
export function orderBlocks(blocks) {
  return [...(blocks ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0) || (a.seq ?? 0) - (b.seq ?? 0));
}

/**
 * 工具卡配对（批量口径）：`tool_use.id` ↔ `tool_result.toolCallId`。
 * 每条调用**恰好一张卡**，顺序 = 声明序（`tool_result` 乱序到达也不改卡片顺序，只填状态与输出）；
 * `Map` 的插入序就是声明序，客户端不再用 `${name}-${序号}` 合成 id。
 * @param {Array<{kind:"toolUse"|"toolResult", id?:string, name?:string, args?:any,
 *                preview?:string, isError?:boolean, durationMs?:number}>} events
 * @returns {Map<string, {id:string,name:string,args:any,state:"done",preview:string|null,isError:boolean,durationMs:number|null}>}
 */
export function pairTools(events) {
  const cards = new Map();
  for (const ev of events ?? []) {
    const id = ev?.id ?? null;
    if (!id) continue;
    let card = cards.get(id);
    if (!card) {
      card = { id, name: ev.name ?? "tool", args: ev.args ?? null, state: "done", preview: null, isError: false, durationMs: null };
      cards.set(id, card);
    }
    if (ev.kind === "toolUse") {
      if (ev.name) card.name = ev.name;
      if (ev.args !== undefined) card.args = ev.args;
      continue;
    }
    // toolResult：并回同一张卡（历史里 tool_use 一定已完整，状态就是「完成」）
    if (ev.name) card.name = ev.name;
    card.isError = ev.isError === true;
    if (ev.durationMs !== undefined && ev.durationMs !== null) card.durationMs = ev.durationMs;
    if (ev.preview) card.preview = ev.preview;
  }
  return cards;
}

/**
 * 一条历史 message 的块：优先用服务端下发的保序 `blocks[]`；
 * 老服务端 / 本地旧缓存没有它，就按改前口径合成「思考 → 正文 → 工具」（顺序信息的诚实降级）。
 * @param {any} m
 * @returns {Array<{type:"thinking"|"text"|"toolCall", index:number}>}
 */
function wireBlocks(m) {
  if (Array.isArray(m.blocks) && m.blocks.length) return m.blocks;
  const out = [];
  if (m.thinking) out.push({ type: "thinking", index: 0, text: m.thinking });
  if (m.text) out.push({ type: "text", index: 1, text: m.text });
  (m.toolCalls ?? []).forEach((call, i) => out.push({ type: "toolCall", index: 2 + i, id: call?.id, name: call?.name, args: call?.args }));
  return out;
}

/**
 * 历史消息 → 客户端渲染项（**唯一**构建函数；live 由 app.js 往同一份块模型里增量写）。
 *
 * 一条 assistant message = 一个 item，`blocks` 按 `index` 排（思考/正文/工具卡可以任意交错），
 * 客户端因此不再有「思考槽在工具槽之前」这种写死的槽位顺序。`toolResult` 是独立消息行，
 * 必须按 `toolCallId` 并回对应工具卡片；丢弃它的话重开会话后卡片只有「完成」、展开看不到输出。
 * @param {Array<any>} messages `/history` 返回的 messages
 * @returns {Array<any>}
 */
export function blocksToItems(messages) {
  const list = messages ?? [];
  // 第一遍：先把 tool_use 与 tool_result 配对（结果行可能乱序，块顺序不能跟着结果序走）。
  const uses = [];
  for (const m of list) {
    if (m?.role !== "assistant") continue;
    for (const b of wireBlocks(m)) {
      if (b.type === "toolCall" && b.id) uses.push({ kind: "toolUse", id: b.id, name: b.name, args: b.args });
    }
  }
  const useIds = new Set(uses.map((u) => u.id));
  const results = [];
  for (const m of list) {
    if (m?.role === "toolResult" || m?.role === "tool") {
      if (!m.toolCallId || !useIds.has(m.toolCallId)) continue; // 孤立结果：没有宿主卡片，丢弃（不新增假消息）
    } else continue;
    results.push({
      kind: "toolResult",
      id: m.toolCallId,
      name: m.toolName,
      preview: m.text,
      isError: m.isError === true,
      durationMs: m.durationMs,
    });
  }
  const cards = pairTools([...uses, ...results]);

  // 第二遍：按消息建 item + 块。
  const items = [];
  for (const m of list) {
    if (m?.role === "user") {
      // `entryId` 是服务端检查点（`/marks`）与分页（`nextBefore`/`around`）的同一把钥匙：
      // 渲染项必须带着它，否则「刻度 → 已加载条目」和 prepend 锚点都没法按身份复原。
      items.push({ role: "user", entryId: rawEntryId(m), text: m.text ?? "", ts: m.ts, el: null, refs: null });
      continue;
    }
    if (m?.role !== "assistant") continue;
    const blocks = [];
    for (const b of wireBlocks(m)) {
      const index = Number.isFinite(b.index) ? b.index : blocks.length;
      if (b.type === "thinking") {
        blocks.push({ kind: "thinking", index, seq: index, key: `thinking:${index}`, text: b.text ?? "" });
      } else if (b.type === "text") {
        blocks.push({ kind: "text", index, seq: index, key: `text:${index}`, text: b.text ?? "" });
      } else if (b.type === "toolCall" && b.id && cards.has(b.id)) {
        // 卡片按 tool_use 的块位置挂，不按「当前 item」/到达序
        blocks.push({ kind: "toolCall", index, seq: index, key: `tool:${b.id}`, tool: cards.get(b.id) });
      }
    }
    const ordered = orderBlocks(blocks);
    const tools = new Map();
    const toolOrder = [];
    for (const b of ordered) {
      if (b.kind !== "toolCall") continue;
      tools.set(b.tool.id, b.tool);
      toolOrder.push(b.tool.id);
    }
    items.push({
      role: "assistant",
      entryId: rawEntryId(m),
      blocks: ordered,
      // 兼容视图（turnTails / 复制 / 朗读 / 历史测试都读它们）：文本由块聚合而来，不在渲染时另算一份
      text: ordered.filter((b) => b.kind === "text").map((b) => b.text).join("\n"),
      thinking: ordered.filter((b) => b.kind === "thinking").map((b) => b.text).join("\n"),
      tools,
      toolOrder,
      streaming: false,
      usage: m.usage ?? null,
      model: m.model ?? null,
      durationMs: m.durationMs ?? null,
      stopReason: m.stopReason ?? null,
      ts: m.ts,
      el: null,
      refs: null,
    });
  }
  return items;
}

/** `blocksToItems` 的旧名字（薄包装）：两条入口共用同一个构建函数，别再分叉。 */
export function historyToItems(messages) {
  return blocksToItems(messages);
}

/**
 * 锚定菜单的落点（F1）：菜单必须从**被点的那一个按钮**旁长出，且永不出窗口。
 * 顺序：左窄栏（图标栏）里右缘对齐会溢出左边 ⇒ 从按钮右侧长出；否则优先下方，
 * 下方放不下就上翻，仍放不下就夹在视口内（clamp）。
 * 纯函数，交给 `test/web-model.mjs` 用假矩形验算；实际测量在 app.js 的 openMenuAt()。
 * @param {{left:number,right:number,top:number,bottom:number}} anchorRect
 * @param {{width:number,height:number}} menuSize
 * @param {{width:number,height:number}} viewport
 * @param {number} [gap] 菜单与按钮之间的缝（px）
 * @returns {{left:number,top:number,placement:"right"|"below"|"above"|"clamped"}}
 */
export function menuPlacement(anchorRect, menuSize, viewport, gap = 10) {
  const EDGE = 4;
  const { right: ar, top: at, bottom: ab } = anchorRect;
  const mw = menuSize.width;
  const mh = menuSize.height;
  const vw = viewport.width;
  const vh = viewport.height;
  const clamp = (v, max) => Math.max(EDGE, Math.min(Math.round(v), Math.round(max)));
  const alignRight = ar - mw;
  // 56px 图标栏：按钮右缘对齐会把菜单推到窗口左边界外，改从按钮右侧长出来
  if (alignRight < EDGE && vw - ar >= mw + gap + EDGE) {
    return { left: ar + gap, top: clamp(at, vh - mh - EDGE), placement: "right" };
  }
  const left = clamp(alignRight, vw - mw - EDGE);
  if (ab + gap + mh <= vh - EDGE) return { left, top: ab + gap, placement: "below" };
  if (at - gap - mh >= EDGE) return { left, top: at - gap - mh, placement: "above" };
  return { left, top: clamp(ab + gap, vh - mh - EDGE), placement: "clamped" };
}

/**
 * 主机 home 的最佳猜测（对齐安卓 `guessHome`）：只认 `/home/<user>`、`/Users/<user>`、`/root`。
 * 猜不到返回 null，路径展示退化为原样 —— 网页拿不到服务端 home，只能从 cwd 里认。
 */
export function guessHome(paths) {
  const re = /^(\/home\/[^/]+|\/Users\/[^/]+|\/root)(\/|$)/;
  for (const path of paths ?? []) {
    const hit = re.exec(String(path ?? "").trim());
    if (hit) return hit[1];
  }
  return null;
}

/** 路径的 `~` 缩写（`/home/me/x` + home=/home/me → `~/x`）。 */
function shortenHome(path, home) {
  const p = String(path ?? "").trim().replace(/[/\\]+$/, "");
  const h = String(home ?? "").trim().replace(/[/\\]+$/, "");
  if (!p) return "";
  if (!h) return p;
  if (p === h) return "~";
  if (p.startsWith(`${h}/`)) return `~${p.slice(h.length)}`;
  return p;
}

/**
 * 窄屏路径标签（对齐安卓 `pathDisplayLabel`）：`~` 缩写后只留末两段（`~/…/foo/bar`）。
 * 末两段以内原样返回，保证「看得出是哪一层」。
 */
export function displayPathLabel(path, home) {
  const raw = String(path ?? "").trim();
  if (!raw) return "";
  if (raw === "/") return "/";
  const shortened = shortenHome(raw, home) || "/";
  if (shortened === "~" || shortened === "/") return shortened;
  const homeBased = shortened.startsWith("~/");
  const body = shortened.replace(/^~\//, "").replace(/^\//, "");
  const segs = body.split("/").filter(Boolean);
  if (segs.length <= 2) return shortened;
  const prefix = homeBased ? "~/" : shortened.startsWith("/") ? "/" : "";
  return `${prefix}…/${segs.slice(-2).join("/")}`;
}

/**
 * 会话组头的两段文案（对齐安卓「名称 + ~ 缩写路径」）：
 * 名称 = cwd 末段，路径 = displayPathLabel；路径与名称相同时不重复画。
 */
export function workspaceHeader(cwd, home) {
  const raw = String(cwd ?? "").trim();
  if (!raw) return { name: "(未知工作区)", path: "" };
  const trimmed = raw.replace(/[/\\]+$/, "");
  const name = trimmed.split(/[/\\]/).pop()?.trim() || raw;
  const path = displayPathLabel(raw, home);
  return { name, path: path === name ? "" : path };
}

/** 工作区分组折叠态存成 JSON 数组（按 cwd 记，含「未分类」组用的那句占位 cwd）。 */
export function parseCollapsedGroups(raw) {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    // 坏数据当作没折叠过，不能因为一条 localStorage 就让抽屉渲染不出来
    return [];
  }
}

/** 翻转某个 cwd 的折叠态，返回新数组（不改入参）。 */
export function toggleCollapsedGroup(list, cwd) {
  const current = [...(list ?? [])];
  return current.includes(cwd) ? current.filter((value) => value !== cwd) : [...current, cwd];
}

/**
 * 「全部过程已收起」的会话集合：`{sessionId: 1}`（口径同 readAt：一个 JSON 对象，按会话记）。
 * 坏数据当作没收起过，不能因为一条 localStorage 就让消息区渲染不出来。
 */
export function parseProcessFolded(raw) {
  try {
    const parsed = JSON.parse(raw ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [id, value] of Object.entries(parsed)) if (value) out[id] = 1;
    return out;
  } catch {
    return {};
  }
}

/** 写入/清除某个会话的「全部过程已收起」，返回新对象（不改入参）。 */
export function setProcessFolded(map, sessionId, folded) {
  const next = { ...(map ?? {}) };
  const id = String(sessionId ?? "");
  if (!id) return next;
  if (folded) next[id] = 1;
  else delete next[id];
  return next;
}

/** 顶栏 ⋯ 那一条「一下收起/展开所有过程」的文案（按当前是否全折叠取反）。 */
export function processFoldLabel(folded) {
  return folded ? "展开全部过程" : "收起全部过程";
}

/**
 * 「过程」组（思考块 / 工具卡）该不该自动展开。
 * - `foldedAll`：用户点了「收起全部过程」⇒ 一律关，**连流式新块也不重开**（R4 的核心诉求）
 * - `touched`：用户手动开关过这一组 ⇒ 不再自动覆盖（返回 null = 保持现状）
 * - `auto`：默认口径（思考块看 `item.streaming`、工具卡看 `state === "running"`）
 * @returns {boolean|null} true/false = 强制开/关；null = 保持原样
 */
export function foldOpenFor({ foldedAll = false, touched = false, auto = false } = {}) {
  if (foldedAll) return false;
  if (touched) return null;
  return Boolean(auto);
}

/** 折叠态分组头右侧的会话数（展开态不显示：列表本身就是答案）。 */
export function groupCollapsedText(count) {
  return `${Number(count) || 0} 个会话`;
}

/**
 * 首屏会话行数：手机慢网下 `/v1/sessions?limit=200` 单响应 90 KB（R1-DIAGNOSIS M6），
 * 首屏只要够填满抽屉的一屏即可，更多由「加载更早」（默认 200）继续翻。
 */
export const FIRST_PAGE_LIMIT = 40;

/**
 * 会话列表分页（服务端契约 `{sessions,total,truncated}`，见 README `/v1/sessions`）。
 * 这里只放纯逻辑，`app.js` 负责请求与渲染：
 *   - 游标取「已载入列表最后一行」的 `updatedAt`（服务端语义：严格小于）；
 *   - 合并按 id 去重，保留先到的行（同 id 不重复渲染）；
 *   - `hasOlderSessions` 用 total 判断是否还有更早的（不靠返回值长度猜）。
 */
export function lastSessionCursor(sessions) {
  const last = Array.isArray(sessions) && sessions.length ? sessions[sessions.length - 1] : null;
  if (!last?.updatedAt) return null;
  return Number.isFinite(Date.parse(last.updatedAt)) ? last.updatedAt : null;
}

/**
 * 「加载更早」的请求路径；没有游标时退化为第一页。
 * `opts.hideEmpty` 追加 `hide_empty=1`：网页抽屉不列「没真的聊过」的空会话
 * （服务端同一开关，`total`/`truncated` 都不含这些行，翻页计数才与看到的一致）。
 * @param {string|null} before `updatedAt` 游标
 * @param {number} [limit]
 * @param {{hideEmpty?:boolean}} [opts]
 */
export function olderSessionsQuery(before, limit = 200, { hideEmpty = false } = {}) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
  const hide = hideEmpty ? "&hide_empty=1" : "";
  if (!before) return `/v1/sessions?limit=${cap}${hide}`;
  return `/v1/sessions?limit=${cap}&before=${encodeURIComponent(before)}${hide}`;
}

/** 分页合并：按 id 去重，先到的行保留（旧页在前，新页追加）。 */
export function mergeSessionPages(existing, incoming) {
  const seen = new Set();
  const out = [];
  for (const row of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!row || !row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

/** 是否还有更早的会话没载入（total 来自服务端全量计数）。 */
export function hasOlderSessions(total, loaded) {
  return Number.isFinite(Number(total)) && Number(total) > (Number(loaded) || 0);
}

// ---------- 会话历史分页 / 本地缓存（X5，对齐安卓 HistoryPaging.kt） ----------

/** 一条原始历史消息的 `entryId`；缺失/空串算没有（老会话的 live 消息可能没 id）。 */
export function rawEntryId(msg) {
  const id = msg?.entryId;
  return typeof id === "string" && id ? id : null;
}

/** 已载入历史里最旧一条的 entryId = 下一次 `before` 游标；没有 id 时返回 null。 */
export function oldestEntryId(messages) {
  if (!Array.isArray(messages) || !messages.length) return null;
  return rawEntryId(messages[0]);
}

/**
 * 打开会话时把「首屏最新一页」并到本地缓存上（对齐安卓 `mergeNewestPage`）：
 * - 新页第一条能在缓存里找到（下标 k）⇒ `缓存[0,k) + 新页`，更早的缓存前缀保留；
 * - 找不到（会话被压缩/分叉，或缓存已是另一段历史）⇒ 换成新页，诚实丢掉过期前缀。
 * 不带 id 的消息一律保守处理：找不到就换成新页。
 */
export function mergeNewestPage(cached, fresh) {
  const old = Array.isArray(cached) ? cached : [];
  const next = Array.isArray(fresh) ? fresh : [];
  if (!old.length) return next;
  if (!next.length) return old;
  const head = rawEntryId(next[0]);
  if (!head) return next;
  const k = old.findIndex((m) => rawEntryId(m) === head);
  if (k < 0) return next;
  return [...old.slice(0, k), ...next];
}

/**
 * 更早一页拼到现有历史前面：按 entryId 去重（已有条目为准，避免同一页被点两次时重复插入）。
 * 缺 id 的条目无法去重，保留在页内（服务端分页已按轮对齐，重复概率低）。
 */
export function mergeOlderPage(older, existing) {
  const seen = new Set();
  for (const m of existing ?? []) {
    const id = rawEntryId(m);
    if (id) seen.add(id);
  }
  const out = [];
  for (const m of older ?? []) {
    const id = rawEntryId(m);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    out.push(m);
  }
  return [...out, ...(Array.isArray(existing) ? existing : [])];
}

/** 历史请求路径；`limit<=0` = 全量（老服务端向后兼容），`before` 为空 = 最新一页。 */
export function historyPageQuery(sessionId, before, limit = 60) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  const base = `/v1/sessions/${encodeURIComponent(sessionId ?? "")}/history`;
  const query = cap ? `?limit=${cap}` : "";
  if (!before) return base + query;
  return `${base}${query ? `${query}&` : "?"}before=${encodeURIComponent(before)}`;
}

/** 历史缓存在 localStorage 里的键（按会话隔离；设置页按前缀统一清理）。 */
export const HISTORY_CACHE_PREFIX = "pihub.history.";
export function historyCacheKey(sessionId) {
  return `${HISTORY_CACHE_PREFIX}${sessionId ?? ""}`;
}

/** 缓存是否过期（按最后写入时刻；`ttlMs <= 0` = 不自动清理）。 */
export function historyCacheExpired(at, now, ttlMs) {
  if (!(ttlMs > 0)) return false;
  const ts = Number(at);
  if (!Number.isFinite(ts) || ts <= 0) return true;
  return now - ts > ttlMs;
}

// ---------- 设置面（X4） ----------

/** 字号档位（对齐安卓 Api.kt fontScale：small/normal/large/xlarge/xxlarge）。 */
export const FONT_SCALE_CHOICES = [
  ["small", "小"],
  ["normal", "标准"],
  ["large", "大"],
  ["xlarge", "特大"],
  ["xxlarge", "特大+"],
];

/** 网页的缩放只作用于阅读区（`.messages`），不缩放固定层/侧栏。 */
const FONT_SCALE_ZOOM = { small: 0.9, normal: 1, large: 1.12, xlarge: 1.25, xxlarge: 1.4 };
export function normalizeFontScale(mode) {
  return Object.prototype.hasOwnProperty.call(FONT_SCALE_ZOOM, mode) ? mode : "normal";
}
export function fontScaleZoom(mode) {
  return FONT_SCALE_ZOOM[normalizeFontScale(mode)];
}

/** 主题：auto（跟随系统）/ light / dark；未知值退回 auto。 */
export const THEME_CHOICES = [
  ["auto", "跟随系统"],
  ["light", "浅色"],
  ["dark", "深色"],
];
export function normalizeTheme(mode) {
  return mode === "light" || mode === "dark" ? mode : "auto";
}

/**
 * 服务端地址重配：接受 `host:port` / `http(s)://host[:port][/path]`，返回同源根地址；
 * 非法（非 http(s)、空、带凭证）返回 null。网页本身由服务端托管，换地址 = 跳到新源重新登录。
 */
export function normalizeOrigin(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const withScheme = /^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  return `${url.protocol}//${url.host}`;
}

/**
 * 朗读用的纯文本：去掉代码围栏/行内代码反引号、标题井号、强调符号与链接语法，保留可读正文。
 * 与安卓 `Tts.kt` 同口径（保留代码内容，只去标记），避免语音把 `**` `[]()` 念出来。
 */
export function speechText(markdown) {
  return String(markdown ?? "")
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .trim();
}

/**
 * 会话用的模型：优先 `/state` 的会话快照，其次历史里最后一条带 model 的 assistant 消息。
 * `starting` 的新会话 live 快照常常还没有 model（F4 用户截图），没有它就只能停在占位；
 * 都拿不到返回 null —— 调用方据此显示「默认」而不是空占位。
 */
export function pickSessionModel(sessionModel, items) {
  if (modelValueCandidates(sessionModel).length) return sessionModel;
  for (let i = (items?.length ?? 0) - 1; i >= 0; i -= 1) {
    const model = items[i]?.model;
    if (modelValueCandidates(model).length) return model;
  }
  return null;
}

// ---------- 新手引导 / 自动更新检查（纯函数，node 可测） ----------

/**
 * 网页端用的版本比较（`x.y.z` + 可选 `-pre`；带 pre 的小于同号正式版）。
 * 服务端有一份严谨实现（src/update-check.mjs），但浏览器不能 import 服务端模块，
 * 这里只做「要不要提示」这一个判断，遇到解析不了的一律当作不比较（返回 null）。
 */
export function compareVersionText(a, b) {
  const parse = (value) => {
    const match = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value ?? "").trim());
    return match ? { n: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? null } : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left.n[i] !== right.n[i]) return left.n[i] < right.n[i] ? -1 : 1;
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  return left.pre < right.pre ? -1 : 1;
}

/** 距上次自动检查是否够久（默认 24 h）；坏时间戳当作「没查过」。 */
export function shouldAutoCheckUpdate(lastCheckedAt, now = Date.now(), ttlMs = 24 * 60 * 60 * 1000) {
  const at = Number(lastCheckedAt);
  if (!Number.isFinite(at) || at <= 0) return true;
  return now - at >= ttlMs;
}

/**
 * `/v1/update` 的响应 → 一条「有新版」横幅文案；没有新版/取数失败/解析不了 → null。
 * 取数失败（`error`）刻意不打扰：新手第一眼最不需要的就是「检查更新失败」。
 */
export function updateNoticeText(payload, { command = "npm i -g pi-hub-server@latest" } = {}) {
  const current = payload?.server?.current;
  const latest = payload?.server?.latest;
  if (!current || !latest) return null;
  const cmp = compareVersionText(current, latest);
  if (cmp === null || cmp >= 0) return null;
  return `服务端有新版本 ${current} → ${latest}（升级：${command}，升级后重启 hub）`;
}

/**
 * `/v1/update` → 更新横幅要显示的内容（`{text, items, all, moreLabel, notesVersion}`）。
 * 条目全部取自 API 的 `server.newer[0]`（本机 CHANGELOG 里比 current 新的段）——
 * 前端不硬编码任何 changelog：服务端解析出什么，三端就显示什么。
 * 没有新版 / 没有条目时返回 `{text, items: [], all: []}`（横幅只显示版本行）。
 */
export function updateBannerView(payload, { maxItems = 3 } = {}) {
  const text = updateNoticeText(payload);
  if (!text) return null;
  const newest = payload?.server?.newer?.[0] ?? null;
  const notes = newest ?? payload?.server?.currentNotes ?? null;
  const all = Array.isArray(newest?.items) ? newest.items : [];
  const items = (all.length ? all : (notes?.items ?? [])).slice(0, maxItems);
  return {
    text,
    items,
    all,
    moreLabel: `展开改了什么（${all.length} 条）`,
    notesVersion: notes?.version ?? null,
  };
}

/**
 * `/v1/update` + `/v1/health` → 设置面板「本版更新 / 关于」的内容。
 * 版本号、日期、条目、运行时长全部来自 API 字段（网页不猜、不写死）。
 */
export function releaseView(update, health = null) {
  const notes = update?.server?.currentNotes ?? null;
  const version = notes?.version ?? update?.server?.current ?? null;
  return {
    version,
    date: notes?.date ?? null,
    title: notes?.title ?? null,
    items: Array.isArray(notes?.items) ? notes.items : [],
    startedAt: health?.startedAt ?? null,
    listen: health?.listen && typeof health.listen === "object" ? health.listen : null,
    liveSessions: Number.isFinite(health?.liveSessions) ? health.liveSessions : null,
    interrupted: Number.isFinite(health?.interrupted) ? health.interrupted : null,
  };
}

/** 运行时长（`startedAt` ISO → 「3 天 2 小时」）；坏时间戳给空串。 */
export function formatUptime(startedAt, now = Date.now()) {
  const ts = Date.parse(startedAt ?? "");
  if (!Number.isFinite(ts)) return "";
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ""}`;
  return `${Math.floor(hours / 24)} 天${hours % 24 ? ` ${hours % 24} 小时` : ""}`;
}

/**
 * `/v1/reach` 的响应 → 新手引导的条目（`{title, lines[]}`）。
 * 只做文案，不碰 DOM：网页端首启弹窗与 README/教程共用同一套「从易到难」措辞。
 */
export function firstRunGuide(reach) {
  const usable = (reach?.candidates ?? []).filter((c) => c.usable);
  const phoneUrls = usable.filter((c) => c.mode !== "loopback").map((c) => c.url);
  const loopbackUrl = usable.find((c) => c.mode === "loopback")?.url ?? `http://127.0.0.1:${reach?.port ?? 6768}`;
  const lines = [
    `① 这台电脑上：浏览器直接开 ${loopbackUrl}，令牌用主机上的 \`pi-hub token\``,
    phoneUrls.length
      ? `② 手机上：App 里填 ${phoneUrls.join(" 或 ")}；配对码在主机上跑 \`pi-hub token --pair\``
      : `② 手机上：现在只监听回环 —— 最快两步是 USB 数据线（adb reverse）或 Tailscale（tailscale serve --bg ${loopbackUrl}），详见教程 §1/§3`,
    "③ 外网也要用：Tailscale（内网）或 tailscale funnel（公网 HTTPS），见教程 §3/§5",
  ];
  return {
    title: "第一次用 pi hub？从易到难挑一条接法",
    lines,
    tutorialUrl: "/tutorial.html",
    firstRun: reach?.firstRun !== false,
  };
}

// ---------- pi 内置斜杠命令（native-slash-r1）----------
// 这些命令由服务端 `/v1/sessions/:id/command` 执行，**不是**发给模型的普通消息；
// 判定条件见 PLAN §1.3：去空白后以 `/` 开头、首 token 命中 `source === "builtin"` 的 name/alias。

/**
 * `text` → `null` 或 `{name, args, cmd}`。
 * `commands` 是 `GET /v1/commands` 的合并表：没有 builtin 行（老服务端 / 拉取失败）时一律 null，
 * 客户端于是照旧走 `/prompt`，不会把 `/xxx` 文本误拦成命令。
 */
export function parseNativeSlash(text, commands = []) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) return null;
  const tokens = trimmed.split(/\s+/);
  const name = tokens[0].slice(1).toLowerCase();
  if (!name) return null;
  const cmd = (commands ?? []).find(
    (c) =>
      c?.source === "builtin" &&
      (String(c.name ?? "").toLowerCase() === name ||
        (Array.isArray(c.aliases) ? c.aliases : []).some((a) => String(a).toLowerCase() === name)),
  );
  if (!cmd) return null;
  return { name: cmd.name, args: tokens.slice(1).join(" "), cmd };
}

/** 路由决策：null = 走原 `/prompt`；否则 `{kind:"command"|"unsupported", parsed}`。 */
export function nativeSlashRoute(text, commands = []) {
  const parsed = parseNativeSlash(text, commands);
  if (!parsed) return null;
  return { kind: parsed.cmd.supported === false ? "unsupported" : "command", parsed };
}

/** 输入框候选过滤：只列可执行的命令（unsupported 的 builtin 不占候选位）。 */
export function slashCandidates(commands = [], needle = "", limit = 8) {
  const q = String(needle ?? "").toLowerCase();
  return (commands ?? [])
    .filter((c) => c && c.supported !== false)
    .filter((c) => String(c.name ?? "").replace(/^\//, "").toLowerCase().includes(q))
    .slice(0, limit);
}

/** 候选右侧的来源文案（builtin 是「内置」，其余沿用服务端 source）。 */
export function slashSourceLabel(source) {
  if (source === "builtin") return "内置";
  return source ?? "";
}

/** `/help` 的本地渲染（命令表来自 localStorage 缓存，不发请求）。 */
export function nativeHelpText(commands = []) {
  const rows = (commands ?? []).filter((c) => c?.source === "builtin" && c.supported !== false);
  if (!rows.length) return "服务端没有返回内置命令表，请升级 pi-hub";
  return [
    "内置命令（输入框里打 / 也能补全）：",
    ...rows.map((c) => `${c.usage || `/${c.name}`} — ${c.description ?? ""}`.trim()),
  ].join("\n");
}

/**
 * `/model` 无参的返回（`{message, list}`）→ 一条可读摘要：
 * `当前模型 X；可用 8 个：a、b、c、d…`。
 * `message` 是服务端已经写好的「当前模型 X」，这里只补清单，不改它的措辞；
 * 清单按 `maxItems` 截断（toast 一行放不下 8 个模型别名），末尾用 `…` 表示还有。
 * 安卓 `NativeSlash.nativeModelListText` 同口径。
 */
export function nativeModelListText(message, list, { maxItems = 4 } = {}) {
  const head = String(message ?? "").trim() || "当前会话还没选模型";
  const items = (Array.isArray(list) ? list : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (!items.length) return head;
  const cap = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : items.length;
  const shown = items.slice(0, cap).join("、");
  return `${head}；可用 ${items.length} 个：${shown}${items.length > cap ? "…" : ""}`;
}

// ---------- 跨端对齐 R1（crossalign-r1 §3）：工作区截断 / 排序 / 每轮用量 ----------

/**
 * 工作区抽屉里每组最多显示几个会话（逐字复刻安卓 `Ui.kt:3939` `workspacePreviewLimit`）：
 * `total <= 3` 全显；否则 base 按 3/4/5/6/7 分档；当前会话所在工作区 +1；结果夹在 3..7。
 * `total` 由调用方给「本组实际能显示的行数」（本地 rows.length，不是服务端磁盘行数）。
 */
export function workspacePreviewLimit(total, active) {
  const n = Math.max(0, Math.trunc(Number(total) || 0));
  if (n <= 3) return n;
  const base = n <= 5 ? 3 : n <= 10 ? 4 : n <= 20 ? 5 : n <= 35 ? 6 : 7;
  const bumped = active ? base + 1 : base;
  return Math.min(n, Math.min(7, Math.max(3, bumped)));
}

/**
 * POSIX 归一化 cwd（与 `src/workspaces.mjs:20-36` 逐字等价，纯字符串、不做 realpath）：
 * 合并重复 `/`、去掉 `.` 段、消解 `..` 段、去尾 `/`；空串/非字符串 → `""`（调用方丢弃 → 进「未分类」）。
 * 绝对路径的 `..` 越过根停在 `/`；相对路径的 `..` 保留（不猜基准目录）。
 * 为什么前端也要有一份：抽屉分组键必须与服务端 `/v1/workspaces` 的 `path` 对齐，
 * 否则同一目录的 `/w/` 与 `/w` 会拆成两组、组头数字也挂不上（W2）。
 */
export function normalizeWorkspacePath(raw) {
  if (typeof raw !== "string" || raw === "") return "";
  const absolute = raw.startsWith("/");
  const segments = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") segments.pop();
      else if (!absolute) segments.push("..");
      continue;
    }
    segments.push(seg);
  }
  const joined = segments.join("/");
  return absolute ? `/${joined}` : joined;
}

/** 组内时间 → 毫秒；`lastUsedAt` 是 ISO 串或 null，坏值当 0（排序放在最后）。 */
function groupLastUsedMs(group) {
  const ms = Date.parse(group?.lastUsedAt ?? "");
  return Number.isFinite(ms) ? ms : 0;
}

/** 组会话数：优先服务端 `sessions`，接口不可达时退回本地行数（绝不用 `sessions + live` 求和）。 */
function groupSessionCount(group) {
  return Number.isFinite(group?.sessions) ? group.sessions : (group?.rows?.length ?? 0);
}

/**
 * 工作区排序三档（PLAN ui-r18 §1，跨端规范 X7）：与安卓 `WorkspaceSort.kt` 逐字同口径。
 * 循环顺序固定：最近活跃 → 客户端交互 → 工作区体积；默认 = 客户端交互（保持 R4「组序不自己跳」）。
 */
export const WORKSPACE_SORT_MODES = [
  { id: "recent", label: "最近活跃" },
  { id: "interaction", label: "客户端交互" },
  { id: "size", label: "工作区体积" },
];

export const DEFAULT_WORKSPACE_SORT = "interaction";

/** 坏值 / 缺失 / 老版本没存过 ⇒ 回落默认（解析口径只在这一点，不在各处重复）。 */
export function workspaceSortModeOf(raw) {
  const id = String(raw ?? "").trim().toLowerCase();
  return WORKSPACE_SORT_MODES.some((m) => m.id === id) ? id : DEFAULT_WORKSPACE_SORT;
}

/** 下一档（循环）。 */
export function nextWorkspaceSortMode(mode) {
  const id = workspaceSortModeOf(mode);
  const index = WORKSPACE_SORT_MODES.findIndex((m) => m.id === id);
  return WORKSPACE_SORT_MODES[(index + 1) % WORKSPACE_SORT_MODES.length].id;
}

/** 排序键的无障碍文案（单一来源；网页 / 安卓同形状：`排序：<label>`）。 */
export function workspaceSortLabel(mode) {
  const id = workspaceSortModeOf(mode);
  const found = WORKSPACE_SORT_MODES.find((m) => m.id === id) ?? WORKSPACE_SORT_MODES[1];
  return `排序：${found.label}`;
}

/** 当前档位短标签（按钮旁边的小字）。 */
export function workspaceSortShortLabel(mode) {
  const id = workspaceSortModeOf(mode);
  return (WORKSPACE_SORT_MODES.find((m) => m.id === id) ?? WORKSPACE_SORT_MODES[1]).label;
}

/**
 * 客户端最近交互顺序（LRU）：把 [path] 提到最前，去重，上限 [cap]。
 * 「按客户端最近交互排序」的唯一输入（与服务端时间戳无关）。纯函数（不改入参）。
 */
export function touchRecentWorkspace(list, path, cap = 12) {
  const current = Array.isArray(list) ? list : [];
  const p = String(path ?? "").trim();
  if (!p) return current.slice();
  const limit = Math.max(1, Math.trunc(Number(cap) || 12));
  return [p, ...current.filter((x) => x !== p)].slice(0, limit);
}

/** 客户端交互顺序 = activePath → recentWorkspaces（都被归一化、去重）。 */
function interactionOrderOf(ctx) {
  const out = [];
  const push = (raw) => {
    const p = normalizeWorkspacePath(raw);
    if (p && !out.includes(p)) out.push(p);
  };
  push(ctx?.activePath);
  for (const p of ctx?.recentWorkspaces ?? []) push(p);
  return out;
}

function indexOfOrder(list, path) {
  const i = list.indexOf(path);
  return i < 0 ? Number.POSITIVE_INFINITY : i;
}

/**
 * 按模式比较两个工作区分组（PLAN ui-r18 §1）。
 * - `recent`：`lastUsedAt` 降序；
 * - `interaction`：交互顺序（activePath → recentWorkspaces）升序；
 * - `size`：组会话数降序 → `lastUsedAt` 降序；
 * 平手一律「上一版相对位置 → path 升序」（确定性，新组不插队）。未分类固定最后。
 */
export function compareWorkspaceGroupsBy(mode, a, b, ctx = {}) {
  const id = workspaceSortModeOf(mode);
  const ap = normalizeWorkspacePath(a?.path);
  const bp = normalizeWorkspacePath(b?.path);
  const aUncategorized = !ap;
  const bUncategorized = !bp;
  if (aUncategorized !== bUncategorized) return aUncategorized ? 1 : -1;
  if (id === "recent") {
    const used = groupLastUsedMs(b) - groupLastUsedMs(a);
    if (used !== 0) return used;
  } else if (id === "interaction") {
    const order = interactionOrderOf(ctx);
    const ai = indexOfOrder(order, ap);
    const bi = indexOfOrder(order, bp);
    if (ai !== bi) return ai < bi ? -1 : 1;
  } else {
    const sessions = groupSessionCount(b) - groupSessionCount(a);
    if (sessions !== 0) return sessions;
    const used = groupLastUsedMs(b) - groupLastUsedMs(a);
    if (used !== 0) return used;
  }
  const prev = Array.isArray(ctx?.previousOrder) ? ctx.previousOrder : [];
  const ai = indexOfOrder(prev, ap);
  const bi = indexOfOrder(prev, bp);
  if (ai !== bi) return ai < bi ? -1 : 1;
  if (ap === bp) return 0;
  return ap < bp ? -1 : 1;
}

/**
 * 兼容旧单参调用：`compareWorkspaceGroups(a,b)` = 「工作区体积」档（W2 的历史口径）。
 * 新代码用 `compareWorkspaceGroupsBy(mode, a, b, ctx)`。
 */
export function compareWorkspaceGroups(a, b) {
  return compareWorkspaceGroupsBy("size", a, b, {});
}

/**
 * 排好序的分组（不改入参；「未分类」组固定最后）。
 * @param {Array<any>} groups
 * @param {"recent"|"interaction"|"size"} [mode] 缺省 = [DEFAULT_WORKSPACE_SORT]
 * @param {{activePath?:string, recentWorkspaces?:string[], previousOrder?:string[]}} [ctx]
 */
export function sortWorkspaceGroups(groups, mode = DEFAULT_WORKSPACE_SORT, ctx = {}) {
  return [...(groups ?? [])].sort((a, b) => compareWorkspaceGroupsBy(mode, a, b, ctx));
}

/**
 * 每轮用量行（W4/R4）：`turn_end.usage` 的真实字段是
 * `{input, output, cacheRead, cacheWrite, reasoning, totalTokens, cost:{total}}`
 * —— 不是 `inputTokens/outputTokens`（WEB-AUDIT P0-1）。
 * 本轮 prompt = `input + cacheRead + cacheWrite`；缓存命中 = `cacheRead / prompt`；
 * 速率 = `output / (durationMs/1000)`（`durationMs` 由 `pi-session.mjs` 的 `turn_end` 透传）；
 * 成本取 `cost.total`（是对象，不是数字）。缺数据的段整段跳过，不编数字。
 *
 * 字段顺序固定（R4 用户口径）：`耗时 · 缓存命中 · 上下文 · 速率 · 费用`；
 * 上下文只报 `216.2k/1M`（tokens/窗口），**不再算百分比，也不显示任何 stopReason**。
 * @param {any} usage
 * @param {{durationMs?:number|null, contextWindow?:number|null}} [opts]
 * @returns {string} `3.7s · 缓存命中 99.9% · 本轮上下文 216.2k/1M · 速率 62.8 tok/s · $0.022` 或 `""`
 */
export function turnUsageText(usage, { durationMs = null, contextWindow = null } = {}) {
  const parts = [];
  const took = formatTurnSeconds(durationMs);
  if (took) parts.push(took);
  if (!usage || typeof usage !== "object") return parts.join(" · ");
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const prompt = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
  if (prompt > 0) {
    parts.push(`缓存命中 ${((num(usage.cacheRead) / prompt) * 100).toFixed(1)}%`);
    const win = formatContextWindow(contextWindow);
    parts.push(`本轮上下文 ${formatTokens(prompt)}${win ? `/${win}` : ""}`);
  }
  const output = num(usage.output);
  const ms = Number(durationMs);
  if (output > 0 && Number.isFinite(ms) && ms > 0) parts.push(`速率 ${(output / (ms / 1000)).toFixed(1)} tok/s`);
  const cost = typeof usage.cost === "number" ? usage.cost : num(usage.cost?.total);
  if (cost > 0) parts.push(`$${cost.toFixed(3)}`);
  return parts.join(" · ");
}

/**
 * 每轮行首的模型名：**只在模型变了时出现**（R4 用户口径：同一个模型别每轮重复一遍）。
 * `previousModel` = 上一条已渲染轮次的模型（app.js 按 state.items 的顺序取），
 * 相同或有空值就省略这个字段，而不是画一个占位。
 */
export function turnModelLabel(model, previousModel) {
  const cur = String(model ?? "").trim();
  if (!cur) return "";
  return cur === String(previousModel ?? "").trim() ? "" : cur;
}

/**
 * 顶栏 ⋯「用量统计」弹层（W4）的行：`state.stats`（会话累计）的每个字段一行，缺失的不显示。
 * 与每轮用量分开取数：`stats.contextUsage` 对非 live 会话是 `null`（README `/v1/sessions/:id/stats`），
 * 所以「本轮上下文」绝不能读它——那是 `turnUsageText(usage)` 的事。
 * @returns {Array<[string, string]>} `[标签, 值]`
 */
export function statsUsageRows(stats) {
  const rows = [];
  const ctx = stats?.contextUsage ?? null;
  if (ctx && Number.isFinite(ctx.percent)) rows.push(["上下文占用", `${Math.round(ctx.percent)}%`]);
  const ctxTokens = Number.isFinite(ctx?.tokens) ? ctx.tokens : stats?.tokens?.total;
  if (Number.isFinite(ctxTokens)) rows.push(["上下文 tokens", formatTokens(ctxTokens)]);
  if (Number.isFinite(ctx?.contextWindow)) rows.push(["上下文窗口", formatTokens(ctx.contextWindow)]);
  const rate = Number(stats?.tokensPerSecond);
  if (Number.isFinite(rate) && rate > 0) rows.push(["速率", `${rate.toFixed(1)} tok/s`]);
  const hit = Number(stats?.cacheHitRate);
  if (Number.isFinite(hit) && hit >= 0) rows.push(["缓存命中", `${(hit * 100).toFixed(1)}%`]);
  const cost = Number(stats?.cost);
  if (Number.isFinite(cost) && cost > 0) rows.push(["累计成本", `$${cost.toFixed(3)}`]);
  if (Number.isFinite(stats?.tokens?.total)) rows.push(["累计 tokens", formatTokens(stats.tokens.total)]);
  if (Number.isFinite(stats?.totalMessages)) rows.push(["消息条数", String(stats.totalMessages)]);
  return rows;
}

/**
 * 「每轮回答末尾的快捷操作行」落点（对齐安卓 `TurnActions.kt#turnTails`）：
 * **一轮里最后一条定稿的 assistant** 才是宿主；正在流式的那条不挂（正文还会变长，
 * 按键没有稳定落点）。优先选有正文的那条（复制/朗読/用量才有意义），
 * 本轮一条正文都没有（被 abort 的空回答、只跑了工具）时退回最后一条定稿 assistant：
 * 那一轮仍然要能「回滚 / 撤回」——以前这种轮拿不到按键，中断了就撒不回来。
 * 返回顺序 = 会话顺序，供渲染层按 item 对象挂 `.turn-actions`。
 *
 * @param {Array<any>} items `state.items`（historyToItems + 流式事件拼出来的渲染项）
 * @param {{streaming?:boolean}} [opts] 整条会话是否正在生成（尾部那条即使 `streaming` 标还没置上也跳过）
 * @returns {Array<{reply:any, user:any|null}>}
 */
export function turnTails(items, { streaming = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  const last = list[list.length - 1] ?? null;
  const out = [];
  let turn = null;
  const flush = () => {
    if (!turn) return;
    let reply = null;
    let fallback = null;
    for (let i = turn.length - 1; i >= 0; i -= 1) {
      const m = turn[i];
      if (m.role !== "assistant" || m.streaming) continue;
      if (!fallback) fallback = m;
      if (String(m.text ?? "").trim()) {
        reply = m;
        break;
      }
    }
    if (!reply) reply = fallback;
    const user = turn.find((m) => m.role === "user") ?? null;
    if (reply && !(streaming && reply === last)) out.push({ reply, user });
  };
  for (const item of list) {
    if (item.role === "user") {
      flush();
      turn = [item];
      continue;
    }
    if (turn) turn.push(item);
    else turn = [item]; // 会话首条 assistant（没有 user 前缀）也算一轮
  }
  flush();
  return out;
}

/**
 * 抽屉会话行的状态标记（网页版的「进行中 / 完成未读」）：
 * - `streaming`：live 且状态是 running/thinking/compacting ⇒ 转圈/脉冲点
 * - `unread`：不是当前会话，且 `updatedAt` 晚于本机已读时间戳 ⇒ 未读点
 *
 * 已读时间戳只存 localStorage（`pihub.readAt`）：跨设备不一致是可接受的，
 * 服务端没有「谁读过」的口径，也不该为这个加接口。
 */
export function sessionIndicator(row, { readAtMs = 0, isCurrent = false } = {}) {
  const status = String(row?.status ?? "");
  const live = Boolean(row?.live);
  const streaming = live && ["running", "thinking", "compacting"].includes(status);
  const updated = Date.parse(row?.updatedAt ?? "");
  const seen = Number(readAtMs) || 0;
  const unread = !streaming && !isCurrent && Number.isFinite(updated) && updated > seen;
  return { streaming, unread };
}

// ---------- 会话右侧进度条（chat-scroll-r2 lane W） ----------
//
// 刻度口径 = PLAN `.pi/plans/r5-paging-focus/PLAN.md` §0.1（r5 起，与安卓同一套）：
// - 刻度集合来自**服务端** `GET /v1/sessions/:id/marks`（会话全局检查点，与已加载多少页无关）；
// - 位置按**序号**均分：`markRatio(k, n) = (k + 0.5) / n`（k 从 0 起、0 = 最旧）——
//   短内容不会把触点挤在一起，像素长度完全不参与；
// - 拖动/点按只决定序号：`markSeekIndex(p, n) = clamp(floor(p * n), 0, n-1)`；
// - 窗口块按「首/末可见刻度序号」给：`markWindow(marks, i, j)`，高度下限 `PROGRESS_WINDOW_MIN_RATIO`。
// 这里全是纯函数（`test/web-model.mjs` 直接 import）：测量与画图在 `web/app.js`。

/** 可见窗口块的最小/最大高度比例（块不短于 6px 视觉，最长不超过半屏）。 */
export const PROGRESS_WINDOW_MIN_RATIO = 0.06;
export const PROGRESS_WINDOW_MAX_RATIO = 0.55;

/** 拖动预览最多字符数（超了加省略号），与安卓 `SCROLL_BAR_PREVIEW_MAX_CHARS` 同值。 */
export const PROGRESS_PREVIEW_MAX_CHARS = 40;

/** 右缘命中区宽度（px）：只有这条竖条内起手才被进度条接管。 */
export const PROGRESS_HIT_WIDTH_PX = 18;

/**
 * 手指 y（视口坐标）→ `#messages.scrollTop` 目标值。**线性、不吸附、不读段数组**：
 * 结果只由 content/viewport/rail 几何决定，换成另一组段首答案一个字节都不变。
 *
 * 距底部目标 `o = (1 - p) * maxScroll`（clamp 0..maxScroll，`maxScroll = contentPx - viewportPx`），
 * 再换算成顶部量的 `scrollTop = maxScroll - o`，等价于 `p * maxScroll`（PLAN §1.1）。
 * 分母是**可滚距离**、不是内容总高：整条轨道都是有效行程，不会在底部留一段拖了不动的死区。
 *
 * r5 起**落点不再走这条映射**（PLAN `.pi/plans/r5-paging-focus/PLAN.md` §0.1：`p` 只决定刻度序号，
 * 由 `markSeekIndex` + 跳转到该检查点）。保留它是 chat-scroll-r2 门禁与单测钉住的线性映射口径。
 *
 * @param {{contentPx:number, viewportPx:number, railTopPx:number, railHeightPx:number, fingerY:number}} geo
 * @returns {number} 目标 `scrollTop`（0 = 最旧，content-viewport = 最新）
 */
export function progressScrollTop({ contentPx = 0, viewportPx = 0, railTopPx = 0, railHeightPx = 0, fingerY = 0 }) {
  const content = Number(contentPx) || 0;
  const viewport = Number(viewportPx) || 0;
  const maxScroll = Math.max(0, content - viewport);
  if (maxScroll <= 0 || !(Number(railHeightPx) > 0)) return 0;
  const p = Math.min(1, Math.max(0, (Number(fingerY) - Number(railTopPx)) / Number(railHeightPx)));
  const fromBottom = Math.min(maxScroll, Math.max(0, (1 - p) * maxScroll));
  return Math.min(maxScroll, Math.max(0, maxScroll - fromBottom));
}

/**
 * 「该不该重定位 scrollTop」的唯一判据（R4：把「贴底」与「跟随生成中的尾部增长」拆开）。
 *
 * 三种情况下才重定位，其余一律不动 `scrollTop`：
 * ① `reason:"user"`   用户主动操作（发送 / 点「↓ 最新」/ 进度条手势）—— 无条件；
 * ② `reason:"block"`  新增块（新消息 / 新思考块 / 新工具卡）—— 贴底才跟到新块开头；
 * ③ `reason:"turnEnd"` 轮次结束（assistant_message / turn_end / settled）—— 贴底才收尾。
 * 尾部**同一个气泡/工具卡变长**（流式增量，`grewByBlock === false`）时即使贴底也不动：
 * 每帧滚底会把上方内容不断往上顶，用户看到的就是「会话视角抽搐」。
 *
 * @param {{pinned?:boolean, reason?:"user"|"block"|"turnEnd"|"growth", grewByBlock?:boolean}} [opts]
 * @returns {boolean}
 */
export function shouldRelocate({ pinned = false, reason = "growth", grewByBlock = false } = {}) {
  if (reason === "user") return true;
  if (reason === "block" || grewByBlock) return Boolean(pinned);
  if (reason === "turnEnd") return Boolean(pinned);
  return false;
}

/**
 * 第 k 条刻度（0 = 最旧）在轨道上的 y 比例：`(k + 0.5) / n`，n = 服务端返回的刻度数。
 *
 * 按**次数**均分、不按像素长度（PLAN `.pi/plans/r5-paging-focus/PLAN.md` §0.1）：
 * 一段只有一句话的轮次和一段满屏长文占同样一格，短内容不会把触点挤在一起。
 * `k` 越界一律夹到 `[0, n-1]`（拖动到轨底那一格给最后一条刻度）。
 *
 * @param {number} k 刻度序号（0 = 最旧）
 * @param {number} n 刻度总数
 * @returns {number} 0..1（0 = 轨道顶，1 = 轨道底）
 */
export function markRatio(k, n) {
  const count = Math.floor(Number(n) || 0);
  if (count <= 0) return 0;
  const index = Math.min(count - 1, Math.max(0, Math.floor(Number(k) || 0)));
  return (index + 0.5) / count;
}

/**
 * 手指在轨道上的归一位置 `p` → 刻度序号：`clamp(floor(p * n), 0, n-1)`。
 * `p` 只决定**序号**，不决定像素落点（落点 = 该检查点条目的上边缘贴视口顶）。
 *
 * @param {number} p 0..1（0 = 轨道顶/最旧）
 * @param {number} n 刻度总数
 * @returns {number} 刻度序号；`n <= 0` ⇒ -1（没有刻度时不该接管拖动）
 */
export function markSeekIndex(p, n) {
  const count = Math.floor(Number(n) || 0);
  if (count <= 0) return -1;
  const finger = Number(p);
  const clamped = Math.min(1, Math.max(0, Number.isFinite(finger) ? finger : 0));
  return Math.min(count - 1, Math.max(0, Math.floor(clamped * count)));
}

/**
 * 可见窗口块：由「视口里首/末可见刻度的序号」给出（不再用像素比例）。
 *
 * `top = i / n`、`bottom = (j + 1) / n`，块高 `bottom - top` 夹到
 * `[PROGRESS_WINDOW_MIN_RATIO, PROGRESS_WINDOW_MAX_RATIO]`，块顶再夹到 `[0, 1 - 块高]`
 * （到底时块不溢出轨道）。视口里一个刻度都没有（超长单条）时调用方传 i = j = 最近的刻度序号，
 * 块自然退化成最小高度。
 *
 * @param {Array<any>} marks 服务端刻度（只用长度 = n）
 * @param {number} firstVisibleMarkIndex 首可见刻度序号；-1/NaN 夹到 0
 * @param {number} lastVisibleMarkIndex 末可见刻度序号；小于首可见时取首可见
 * @returns {{top:number, height:number}} 0 = 最旧/轨道顶，1 = 最新/轨道底
 */
export function markWindow(marks, firstVisibleMarkIndex, lastVisibleMarkIndex) {
  const n = Array.isArray(marks) ? marks.length : 0;
  if (n <= 0) return { top: 0, height: PROGRESS_WINDOW_MIN_RATIO };
  const clampIndex = (value) => {
    const index = Math.floor(Number(value));
    if (!Number.isFinite(index)) return 0;
    return Math.min(n - 1, Math.max(0, index));
  };
  const first = clampIndex(firstVisibleMarkIndex);
  const last = Math.max(first, clampIndex(lastVisibleMarkIndex));
  const top = first / n;
  const span = (last + 1) / n - top;
  const height = Math.min(PROGRESS_WINDOW_MAX_RATIO, Math.max(PROGRESS_WINDOW_MIN_RATIO, span));
  return { top: Math.min(top, 1 - height), height };
}

/**
 * 服务端 `/marks` → 刻度渲染列表（纯搬运 + 预览再截一次）。
 *
 * 服务端已经是「一轮一条 user + 该轮最后一条有正文的 ai」的口径，这里**不再**从 items 自算任何刻度
 * （那正是用户报的错：只看得到已加载范围内的检查点）。`index` 保留服务端序号 k（它决定 `markRatio`），
 * 所以缺 `entryId` 的刻度只跳过绘制、不挤占别人的位置。
 *
 * @param {Array<{entryId?:string, kind?:string, preview?:string, turnIndex?:number}>} marks
 * @returns {Array<{index:number, entryId:string, kind:"user"|"ai", preview:string, turnIndex:number|null}>}
 */
export function progressTickMarks(marks) {
  const list = Array.isArray(marks) ? marks : [];
  const out = [];
  list.forEach((mark, index) => {
    const entryId = typeof mark?.entryId === "string" ? mark.entryId : "";
    if (!entryId) return; // 没有 entryId 的刻度跳不过去，画了也点不动
    out.push({
      index,
      entryId,
      kind: mark.kind === "ai" ? "ai" : "user",
      preview: progressPreviewText(mark.preview ?? ""),
      turnIndex: Number.isFinite(Number(mark.turnIndex)) ? Number(mark.turnIndex) : null,
    });
  });
  return out;
}

/**
 * 刻度 → 它在**已加载**渲染项里的下标；拿不到（该检查点还没加载）返回 -1。
 * 映射靠 `entryId`（`blocksToItems` 与 live 项都带这个字段），不用轮次序号猜。
 *
 * @param {{entryId?:string}} mark
 * @param {Array<{entryId?:string|null}>} items
 * @returns {number}
 */
export function resolveMarkItemIndex(mark, items) {
  const id = typeof mark?.entryId === "string" ? mark.entryId : "";
  if (!id) return -1;
  const list = Array.isArray(items) ? items : [];
  return list.findIndex((item) => item?.entryId === id);
}

/**
 * 历史请求路径（`around` 分支）：以 entryId 为中心取前后各约 limit/2 条。
 * 服务端在会话首/尾夹紧；`around` 不在会话里 ⇒ 404 `unknown_entry`（调用方提示「该检查点已不存在」）。
 *
 * @param {string} sessionId
 * @param {string} entryId
 * @param {number} [limit]
 * @returns {string}
 */
export function historyAroundQuery(sessionId, entryId, limit = 60) {
  const base = `/v1/sessions/${encodeURIComponent(sessionId ?? "")}/history`;
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 60;
  return `${base}?limit=${cap}&around=${encodeURIComponent(entryId ?? "")}`;
}

/**
 * 拖动预览文案：取该轮 user 消息正文的**首个非空行**，超过 `maxChars` 截断加省略号；
 * 只有附件（正文为空）给「（附件）」。只用于提示，不影响落点。
 */
export function progressPreviewText(text, maxChars = PROGRESS_PREVIEW_MAX_CHARS) {
  const line = String(text ?? "")
    .split("\n")
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  if (!line) return "（附件）";
  return line.length > maxChars ? `${line.slice(0, maxChars)}…` : line;
}

/**
 * 起手点是否落在右缘命中区内（`clientX` 从窗口左数，`rightPx` = 消息区右缘）。
 * 只有命中区内才接管手势，其它区域照常滚列表/选文字。
 */
export function progressHitTest(clientX, rightPx, hitWidthPx = PROGRESS_HIT_WIDTH_PX) {
  const x = Number(clientX);
  const right = Number(rightPx);
  if (!Number.isFinite(x) || !Number.isFinite(right)) return false;
  return x <= right && x >= right - hitWidthPx;
}

// ---------- 会话血缘展示（r6-compat lane C-W） ----------
//
// 契约真源：`.pi/plans/r6-compat/PLAN.md` §3（服务端 lane C2 落的会话行 `lineage`）。
// 三层：抽屉行徽标（`lineageBadge`）/ 会话头部面包屑（`lineageCrumbs`）/ 新会话插入（`insertSessionRow`）。
// 全部是纯函数（`test/web-model.mjs` 直接 import 夹子行），DOM 与点击在 `web/app.js`。

/** `kind`/`relation` 的展示文案（两处共用一套，不各写一份）。 */
export const LINEAGE_BADGE_TEXT = {
  handoff: { glyph: "⇄", parent: "交棒自", children: "交棒给" },
  fork: { glyph: "⑂", parent: "派生自", children: "派生出" },
};

/** 徽标里的会话短 id 长度（与抽屉里「没有标题时用 id 前 8 位」同一口径）。 */
export const SHORT_ID_LEN = 8;

/** 抽屉/面包屑里的会话短名：id 前 8 位。 */
export function shortSessionId(id, len = SHORT_ID_LEN) {
  const raw = typeof id === "string" ? id : "";
  return raw ? raw.slice(0, len) : "";
}

/** 徽标文案里 `source:"pi"` 的补充标记：来自 pi 原生写的会话头（TUI 的 fork/handoff）。 */
export const LINEAGE_TUI_MARK = "（TUI）";

/** 面包屑最多显示几段（含「当前」）；更长祖先链折叠成行首 `…`。 */
export const LINEAGE_CRUMB_MAX = 3;
/** 面包屑每段的字数上限（顶栏 `#session-sub` 只有一行）。 */
export const LINEAGE_CRUMB_LABEL_MAX = 12;

/**
 * 抽屉行的血缘徽标文案。
 *
 * - 有 `parentId` ⇒ `⇄ 交棒自 <父短id>` / `⑂ 派生自 <父短id>`（按 `relation`），
 *   `source:"pi"` 时补 `（TUI）`（这条边来自会话头，hub 没有交接记录）。
 * - 有 `childIds` ⇒ `⇄ 交棒给 N` / `⑂ 派生出 N`。子边的 `relation` 契约里不单独给，
 *   所以取本行的 `relation`；本行没有父边（父会话行，`relation` 为 null）时问 `childRelationOf(首个子 id)`，
 *   都问不到才按 `fork`（pi 原生分不清 fork/handoff，服务端也是这个兜底口径）。
 * - 没有父也没有子 ⇒ `null`：**无血缘的行一个徽标都不画**（不是画空串占位）。
 *
 * @param {{parentId?:string|null, childIds?:string[], relation?:string|null, source?:string|null}|null} lineage
 * @param {{childRelationOf?:(id:string)=>("fork"|"handoff"|null)}} [opts]
 * @returns {{parent:{relation:string,glyph:string,id:string,short:string,tui:boolean,text:string}|null,
 *            children:{relation:string,glyph:string,ids:string[],count:number,text:string}|null}|null}
 */
export function lineageBadge(lineage, { childRelationOf = null } = {}) {
  if (!lineage || typeof lineage !== "object") return null;
  const parentId = typeof lineage.parentId === "string" && lineage.parentId ? lineage.parentId : null;
  const childIds = (Array.isArray(lineage.childIds) ? lineage.childIds : []).filter((id) => typeof id === "string" && id);
  if (!parentId && !childIds.length) return null;
  const own = LINEAGE_BADGE_TEXT[lineage.relation] ? lineage.relation : null;
  const parent = parentId
    ? (() => {
        const relation = own ?? "fork";
        const meta = LINEAGE_BADGE_TEXT[relation];
        const short = shortSessionId(parentId);
        const tui = lineage.source === "pi";
        return { relation, glyph: meta.glyph, id: parentId, short, tui, text: `${meta.glyph} ${meta.parent} ${short}${tui ? LINEAGE_TUI_MARK : ""}` };
      })()
    : null;
  const children = childIds.length
    ? (() => {
        const relation = own ?? childRelationOf?.(childIds[0]) ?? "fork";
        const meta = LINEAGE_BADGE_TEXT[relation] ?? LINEAGE_BADGE_TEXT.fork;
        return { relation, glyph: meta.glyph, ids: childIds, count: childIds.length, text: `${meta.glyph} ${meta.children} ${childIds.length}` };
      })()
    : null;
  return { parent, children };
}

/** 子会话列表最多展开几条（其余折叠成「还有 N 个」）。 */
export const LINEAGE_CHILD_SHOW_MAX = 5;

/** 子会话列表的折叠余数文案：不超出上限返回空串（不画这一行）。 */
export function lineageChildRestText(shown, total) {
  const n = Math.max(0, Math.min(Number(shown) || 0, Number(total) || 0));
  const rest = (Number(total) || 0) - n;
  return rest > 0 ? `还有 ${rest} 个` : "";
}

/**
 * 会话头部面包屑：`祖先A › 父 › 当前`，**最多 3 段**，更长的祖先链折叠成行首 `…`。
 * 父链一律按 `/v1/sessions` 行的 `lineage.parentId` 往上走（`rowOf` 注入），不另存一份状态；
 * `seen` 防环（坏数据不会把面包屑走成无限循环）。
 * 只有一段（没有父）⇒ 返回空数组：顶栏不显示一条只有自己的「面包屑」。
 *
 * @param {string} id 当前会话
 * @param {(id:string)=>any} rowOf 会话行查询（抽屉里已载入的行）
 * @param {{maxSegments?:number, labelMax?:number}} [opts]
 * @returns {Array<{id:string|null,label:string,current:boolean,ellipsis?:boolean}>}
 */
export function lineageCrumbs(id, rowOf, { maxSegments = LINEAGE_CRUMB_MAX, labelMax = LINEAGE_CRUMB_LABEL_MAX } = {}) {
  if (!id || typeof rowOf !== "function") return [];
  const rawCap = Number(maxSegments);
  const cap = Number.isFinite(rawCap) && rawCap >= 1 ? Math.floor(rawCap) : LINEAGE_CRUMB_MAX;
  const chain = [{ id, label: crumbLabel(rowOf(id), id, labelMax) }];
  const seen = new Set([id]);
  let cur = rowOf(id)?.lineage?.parentId;
  let guard = 0;
  while (cur && typeof cur === "string" && !seen.has(cur) && guard < LINEAGE_CRUMB_MAX * 8) {
    seen.add(cur);
    guard += 1;
    chain.unshift({ id: cur, label: crumbLabel(rowOf(cur), cur, labelMax) });
    cur = rowOf(cur)?.lineage?.parentId;
  }
  if (chain.length < 2) return [];
  const kept = chain.slice(-cap).map((seg, i, all) => ({ id: seg.id, label: seg.label, current: i === all.length - 1 }));
  if (chain.length > cap) kept.unshift({ id: null, label: "…", ellipsis: true, current: false });
  return kept;
}

/** 面包屑一段的文案：会话标题优先（换行压成空格），没有标题退回短 id；超长截断。 */
function crumbLabel(row, id, maxChars) {
  const title = String(row?.name || row?.preview || "").replace(/\s+/g, " ").trim();
  if (!title) return shortSessionId(id);
  const max = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : LINEAGE_CRUMB_LABEL_MAX;
  return title.length > max ? `${title.slice(0, max)}…` : title;
}

/** 面包屑的整行文本（`#session-sub` 的纯文本口径，与可点的分段一一对应）。 */
export function lineageCrumbText(crumbs, separator = " › ") {
  return (Array.isArray(crumbs) ? crumbs : []).map((seg) => seg?.label ?? "").filter(Boolean).join(separator);
}

/** 抽屉里 `new` 徽标的存活时长（30s，PLAN §3.2 的「标 new 徽标 30s」）。 */
export const NEW_BADGE_MS = 30_000;

/** `new` 徽标是否还没过期（`expiresAt` 缺失/坏值 ⇒ 不显示）。 */
export function newRowBadge(expiresAt, now = Date.now()) {
  const at = Number(expiresAt);
  return Number.isFinite(at) && at > Number(now);
}

/**
 * `session_added` 落抽屉（PLAN §3.2）：新行**置顶**，同 id 的旧行按服务端这份最新快照替换
 * （幂等重放/重连不产生重复行）。不改入参、不动当前会话。
 * 置顶能否真的排在组头由 `groupSessions` 的 `updatedAt` 降序决定 ⇒ 调用方负责给新行一个「现在」的时间戳。
 *
 * @param {Array<any>} sessions 抽屉现有行
 * @param {any} row 事件里的 `session`
 * @returns {Array<any>}
 */
export function insertSessionRow(sessions, row) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id) return list;
  return [row, ...list.filter((r) => r?.id !== row.id)];
}

// ---------- 插件注入消息的标签（pi-plugins `notifyTag`，语法已冻结） ----------
//
// PLAN §6.5：插件注入的消息一律以 `【pi:<source>[:<kind>]】` 开头（如 `【pi:handoff:kickoff】`），
// 用户手敲的消息没有标签。标签内**只有一个冒号分隔符**、token 只允许小写字母/数字/`.-_`：
// 手敲的 `【注意】`、`【pi:】`、大小写混写的都不算（否则会把用户正文当系统条收起来）。
// 标签后面的正文（kickoff 的 `# <goal>`）原样保留，由渲染端决定要不要展开。

export const NOTIFY_TAG_RE = /^\s*【pi:([a-z0-9][a-z0-9._-]*)(?::([a-z0-9][a-z0-9._-]*))?】/;

/**
 * 消息正文开头的插件标签。
 * @param {unknown} text
 * @returns {{tag:string, source:string, kind:string|null, body:string}|null}
 */
export function notifyTagOf(text) {
  const raw = typeof text === "string" ? text : "";
  const m = NOTIFY_TAG_RE.exec(raw);
  if (!m) return null;
  const source = m[1];
  const kind = m[2] ?? null;
  return { tag: `【pi:${source}${kind ? `:${kind}` : ""}】`, source, kind, body: raw.slice(m[0].length).trim() };
}

// ---------- 子代理徽标 / 面板（r7-subagent-panel V1+V2） ----------

/**
 * 徽标文案（`子代理 15 个（活跃 5）`）。空会话 / 缺字段 / 旧服务端 ⇒ 空串，调用方据此隐藏徽标。
 * 口径与服务端 `GET /v1/subagents` 的 `total`/`active` 一致（前端不另算）。
 */
export function subagentBadgeText(view) {
  const total = Number(view?.total);
  if (!Number.isFinite(total) || total <= 0) return "";
  const active = Number(view?.active);
  return `子代理 ${total} 个（活跃 ${Number.isFinite(active) ? Math.max(0, active) : 0}）`;
}

/** 失败原因是 failed 专属行：其它状态（含 complete/stopped）即使带了字段也不显示。 */
export const SUBAGENT_FAILURE_STATE = "failed";

/** `status.json.steps[]` 的 label 可能为空：退回 agent 名，再退回短 runId。 */
function subagentRowLabel(raw) {
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (label) return label;
  const agent = typeof raw.agent === "string" ? raw.agent.trim() : "";
  if (agent) return agent;
  return shortSessionId(String(raw.runId ?? ""));
}

/**
 * 面板一行（展示文案全部在这里定，app.js 只负责画 DOM）。
 * @param {Record<string, unknown>} raw 服务端 `agents[]` 的一项
 */
export function subagentRow(raw) {
  const state = typeof raw?.state === "string" && raw.state ? raw.state : "unknown";
  const tools = Number(raw?.toolCount);
  const turns = Number(raw?.turnCount);
  const reason = typeof raw?.failureReason === "string" ? raw.failureReason.trim() : "";
  return {
    runId: typeof raw?.runId === "string" ? raw.runId : "",
    label: subagentRowLabel(raw ?? {}),
    agent: typeof raw?.agent === "string" ? raw.agent : "",
    state,
    durationText: formatDuration(raw?.durationMs),
    toolsText: Number.isFinite(tools) ? `工具 ${Math.max(0, tools)} 次` : "",
    turnsText: Number.isFinite(turns) ? `${Math.max(0, turns)} 轮` : "",
    failure: state === SUBAGENT_FAILURE_STATE ? reason : "",
  };
}

/**
 * 面板视图：区分「旧服务端没有 agents 字段（无法枚举）」「空会话（暂无子代理）」「有清单」。
 * 旧服务端只回 V1 字段 ⇒ `agents` 缺失，`unavailable` 为 true，**不抛错、不把面板画空**。
 */
export function subagentPanelView(data) {
  const agents = Array.isArray(data?.agents) ? data.agents : null;
  if (!agents) return { unavailable: true, empty: false, truncated: false, rows: [] };
  const rows = agents.map(subagentRow);
  return { unavailable: false, empty: rows.length === 0, truncated: data?.truncated === true, rows };
}
