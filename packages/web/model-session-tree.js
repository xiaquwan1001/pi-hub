// /entries 是追加日志，不是展示顺序。先建完整拓扑，再过滤；不拿时间、轮次或 /history 猜父节点。
import { REWIND_KINDS as K, REWIND_LANDING, danglingToolCallOnPath, rewindPointInfo, rewindPreviewText } from "./rewind-points.js";

const validId = (id) => typeof id === "string" && id.length > 0 && !/\s/.test(id);
const conversation = new Set([K.USER, K.SYSTEM, K.ASSISTANT, K.INTERRUPTED, K.CUSTOM_MESSAGE, K.COMPACTION, K.BRANCH_SUMMARY]);

/** 允许多根；缺父、重号及环所在的子树无法证明落点，整段跳过。显式 null 是回到根之前。 */
export function buildSessionTree({ entries, leafId }) {
  const byId = new Map(), duplicates = new Set(), labels = new Map();
  for (const entry of entries) {
    if (!validId(entry?.id)) continue;
    if (byId.has(entry.id)) duplicates.add(entry.id);
    byId.set(entry.id, { entry, children: [], active: false });
  }
  for (const id of duplicates) byId.delete(id);
  const roots = [];
  for (const node of byId.values()) {
    const { entry } = node;
    // /entries 不携带 display 等展示依据。保留通知的拓扑与回退锚点，不将其正文带入搜索、预览或草稿。
    node.point = rewindPointInfo(entry.type === "custom_message" ? { type: entry.type } : entry, true);
    if (node.point?.kind === K.LABEL && validId(entry.targetId)) {
      labels.set(entry.targetId, typeof entry.label === "string" ? entry.label : "");
    }
    const parent = entry.parentId;
    if (parent === null) roots.push(node);
    else byId.get(parent)?.children.push(node);
  }
  // leaf 不一定是末条，甚至可能有后代。active 同时给非法环提供停止条件。
  for (let n = byId.get(leafId); n && !n.active; n = byId.get(n.entry.parentId)) n.active = true;
  const ordered = [], stack = [];
  function pushChildren(children) {
    // 当前分支优先，其余同级维持追加顺序。不递归：真实会话常有数千层单子链。
    let first;
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i].active) first = children[i];
      else stack.push(children[i]);
    }
    if (first) stack.push(first);
  }
  pushChildren(roots);
  while (stack.length) {
    const node = stack.pop();
    const { id, parentId, timestamp } = node.entry;
    const { point } = node;
    const label = labels.get(id) || "";
    const current = id === leafId;
    const chat = conversation.has(point?.kind) &&
      (point.kind !== K.ASSISTANT || point.textPreview || node.entry.message?.stopReason === "error");
    ordered.push({ id, parentId, timestamp, point, label, current, active: node.active, basic: Boolean(chat || current || label) });
    pushChildren(node.children);
  }
  const located = leafId === null || ordered.some((row) => row.current);
  return { ordered, leafId, entries, byId, located, incomplete: !located || ordered.length !== entries.length };
}

/** 仅分叉时缩进。隐藏工具或设置时，其后代挂到最近可见祖先，不改真实的 parentId / landing。 */
export function sessionTreeRows(tree, { mode = "chat", query = "" } = {}) {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const root = { depth: 0, count: 0, guides: "" }, ancestors = new Map(), rows = [];
  for (const node of tree.ordered) {
    const parent = ancestors.get(node.parentId) ?? root;
    const visible = node.current || (node.point && (node.basic || mode === "all" || tokens.length));
    if (!visible) {
      ancestors.set(node.id, parent);
      continue;
    }
    const row = { ...node, parent, index: ++parent.count, count: 0 };
    ancestors.set(node.id, row);
    rows.push(row);
  }
  for (const row of rows) {
    const { parent, index } = row;
    const split = parent.count > 1;
    row.depth = parent.depth + Number(split);
    row.branches = split ? parent.count : 0;
    // 只保留最近四层的连接线，深树不挤掉正文，不为每行复制整条祖先链。
    const last = parent.count === index;
    const prefix = split ? parent.guides.slice(-6) : parent.guides;
    row.guides = split ? prefix + (last ? "  " : "│ ") : prefix;
    row.connector = (row.depth > 4 ? "…" : "") + (split ? prefix + (last ? "└─" : "├─") : prefix);
    delete row.parent;
  }
  return rows.filter((row) => {
    if (tokens.length) {
      // 标签挂在目标上搜索，不把写入标签的记账条目也当成同名书签。它仍可按自身 ID 查到。
      const text = (row.point?.kind === K.LABEL ? row.id : [row.id, row.label, row.point?.textPreview, row.point?.toolName].join(" ")).toLowerCase();
      return tokens.every((part) => text.includes(part));
    }
    return mode !== "branches" || row.current || row.branches || row.count !== 1 || row.label;
  });
}

/** 只在点选时计算实际落点的警告，不把兄弟枝的 toolResult 当成已配对。 */
export function sessionTreeTarget(tree, row) {
  if (!row?.point) return null;
  const before = row.point.landing === REWIND_LANDING.BEFORE;
  const landingId = before ? row.parentId : row.id;
  const entry = tree.byId.get(row.id).entry;
  const notice = row.point.kind === K.CUSTOM_MESSAGE;
  const text = notice ? "" : rewindPreviewText(entry, row.point.kind);
  return {
    id: row.id, before, landingId, notice,
    preview: text.length > 1200 ? `${text.slice(0, 1200)}…` : text,
    warning: landingId !== null && danglingToolCallOnPath(tree.entries, landingId),
  };
}
