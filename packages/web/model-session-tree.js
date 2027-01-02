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
  const ordered = [], stack = [], siblingIndex = new Map();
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
    // 分支号只按实际兄弟关系分配，过滤、折叠、换页不重排。单子链共享，深树仅留末三段。
    const parent = byId.get(parentId);
    let branch = parent?.branch;
    if ((parent?.children ?? roots).length > 1) {
      const index = (siblingIndex.get(parentId) ?? 0) + 1;
      siblingIndex.set(parentId, index);
      branch = { id, trail: [...(branch?.trail.slice(-2) ?? []), index], level: (branch?.level ?? 0) + 1 };
    }
    node.branch = branch;
    ordered.push({ id, parentId, timestamp, point, label, branch, current, active: node.active, basic: Boolean(chat || current || label) });
    pushChildren(node.children);
  }
  const located = leafId === null || ordered.some((row) => row.current);
  return { ordered, leafId, entries, byId, located, incomplete: !located || ordered.length !== entries.length };
}

// 所有投影都从前序遍历出发，隐藏的中间节点让子孙挂到最近的可见祖先。
// parent 仅参与布局，parentId 始终指向真实落点。
function project(nodes, include) {
  const root = { count: 0, descendants: 0, depth: 0, guides: [] };
  const ancestors = new Map(), rows = [];
  for (const node of nodes) {
    const parent = ancestors.get(node.parentId) ?? root;
    let row = parent;
    if (include(node)) {
      row = { ...node, parent, index: ++parent.count, count: 0, descendants: 0 };
      rows.push(row);
    }
    ancestors.set(node.id, row);
  }
  for (const row of rows) {
    const { parent, index } = row;
    const split = parent.count > 1;
    row.depth = parent.depth + Number(split);
    row.branches = split ? parent.count : 0;
    const last = parent.count === index;
    // 仅保留最近四层；单子链复用轨道，浏览器将相邻行的线段连起来。
    const prefix = split ? parent.guides.slice(-3) : parent.guides;
    row.guides = split ? [...prefix, last ? "blank" : "through"] : prefix;
    row.lines = split ? [...prefix, last ? "end" : "fork"] : prefix;
  }
  return rows;
}

function matches(row, tokens) {
  // 标签挂在目标上搜索，不让记账条目也变成同名书签。
  const text = row.point?.kind === K.LABEL ? row.id : [row.id, row.label, row.point?.textPreview, row.point?.toolName].join(" ");
  const lower = text.toLowerCase();
  return tokens.every((part) => lower.includes(part));
}

export function sessionTreeRows(tree, { mode = "chat", query = "", folded = new Set() } = {}) {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let rows = project(tree.ordered, (node) => {
    if (!node.current && !node.point) return false;
    if (tokens.length) return matches(node, tokens);
    if (mode === "user") return node.point?.kind === K.USER;
    if (mode === "label") return node.label;
    return node.basic || mode === "all";
  });
  if (!tokens.length && mode === "branches") {
    const keep = new Set(rows.filter((r) => r.current || r.branches || r.count !== 1 || r.label).map((r) => r.id));
    rows = project(tree.ordered, (node) => keep.has(node.id));
  }

  // 与 pi 一致，折叠的是根或分叉后的段首，不是任意单子链。计数不随内层折叠而变。
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    row.parent.descendants += row.descendants + 1;
  }
  const visible = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], { parent } = row;
    row.foldable = row.count > 0 && (!parent.id || parent.count > 1);
    row.folded = row.foldable && folded.has(row.id);
    if (row.folded) i += row.descendants;
    row.up = parent.start ?? visible.length;
    row.start = !parent.id || row.branches ? visible.length : row.up;
    delete row.parent;
    visible.push(row);
  }
  return visible;
}

/** 左：上一个段首。右：沿第一个可见孩子，直到下一个段首或末端（不越到兄弟枝）。 */
export function treeSegmentIndex(rows, index, right) {
  if (!right) return rows[index].up;
  while (rows[index].count && !rows[index].folded) {
    const split = rows[index].count > 1;
    index++;
    if (split) break;
  }
  return index;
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
