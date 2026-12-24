/**
 * 工作区汇总（`GET /v1/workspaces` 的纯函数层）。
 *
 * 为什么要归一化 cwd：会话文件里的 `cwd` 是原样落盘的字符串，同一目录可能以 `/w`、`/w/`、
 * `/w/.` 三种写法出现（不同客户端/不同 pi 版本建会话时给的不一样）。按原样分组会让同一个工作区
 * 在客户端抽屉里出现两行、会话数各算一半，所以分组键必须先用 POSIX 规则折叠。
 *
 * 为什么不做 realpath：这个函数要能被单测与请求路径反复调用（每次请求都跑一遍全部会话），
 * realpath 是文件系统操作，目录被删/未挂载/网络盘慢都会让「列表页」跟着卡或抛。
 * 归一化只做字符串层面的 POSIX 折叠（与 `path.posix.normalize` 同口径，但不 import `path`）。
 */

/**
 * POSIX 归一化：合并重复 `/`、去掉 `.` 段、消解 `..` 段、去尾 `/`。
 * 空串/非字符串 → 空串（调用方据此丢弃「没有 cwd 的会话」）。
 * 绝对路径的 `..` 越过根时停在 `/`（POSIX 语义）；相对路径的 `..` 保留（不猜基准目录）。
 * @param {unknown} raw 会话行/registry 快照里的 `cwd`
 * @returns {string}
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
  if (absolute) return `/${joined}`;
  return joined;
}

/** 目录名（客户端抽屉那一行的标题）：末段；根 `/` 就是 `/` 本身。 */
function workspaceName(workspacePath) {
  const last = workspacePath.split("/").filter(Boolean).pop();
  return last ?? workspacePath;
}

/** 时间字段 → 毫秒；`updatedAt` 是 ISO 串，`updatedAtMs`/`lastActivityMs` 是数字，都可能缺。 */
function toMs(...values) {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v) {
      const ms = Date.parse(v);
      if (Number.isFinite(ms)) return ms;
    }
  }
  return 0;
}

/** `limit` 夹在 1..2000：默认 500 与 PLAN §2.1 一致，越界只夹不抛（路由层已挡非正整数）。 */
function clampLimit(limit) {
  const n = Number(limit);
  const base = Number.isFinite(n) ? Math.trunc(n) : 500;
  return Math.min(2000, Math.max(1, base));
}

/**
 * 把会话行 + live 快照按归一化 cwd 聚成工作区表。
 *
 * - `sessions` 只数磁盘会话行（`sessions-index` 的一级会话文件）；`live` 单独数 registry 里的活跃会话，
 *   两者不混：刚建还没落盘的会话 `sessions=0, live=1`，客户端据此知道「服务端有活跃会话」。
 * - `lastUsedAt` = max(会话行 `updatedAt`, live 的内容 `updatedAt`)；两处都没有时间（不现实，但保持诚实）
 *   时给 `null`，客户端按 0 处理（PLAN §1 约束 3：未知 = 最近，不能静默隐藏）。
 *   live 行缺 `updatedAt` 的旧形状才回落 `lastActivity`（只读 RPC / lease 会刷新它，不能优先用）。
 * - 排序：`lastUsedAt` 降序（缺失排最后）→ `path` 升序，与 `sortSessionRows` 一样是确定序，请求之间不抖。
 * - `exists`（只增字段）：该工作区目录当前是否真实存在。由调用方在会话行/ live 行上带 `cwdExists`
 *   传入；缺字段按 `true` 处理（纯函数不碰文件系统，旧调用方/单测口径不变）。客户端据此不把
 *   已移动/已删除的旧工作区当搜索命中。
 *
 * @param {Array<{cwd?:string|null, updatedAt?:string|null, updatedAtMs?:number|null, cwdExists?:boolean}>} rows 全量会话行
 * @param {Array<{cwd?:string|null, updatedAt?:string|null, lastActivity?:string|null, lastActivityMs?:number|null, cwdExists?:boolean}>} liveRows `registry.list()` 快照（含内容时间 `updatedAt`）
 * @param {{limit?:number, inactive?:Set<string>}} [opts]
 *   `inactive` = 被标记不活跃的归一化路径（缺省空表）；命中的行 `inactive:true`，**仍留在列表里**
 *   （客户端负责收进折叠段，服务端不隐藏）。
 * @returns {{workspaces:Array<{path:string,name:string,sessions:number,live:number,lastUsedAt:string|null,inactive:boolean,exists:boolean}>, total:number, truncated:boolean}}
 */
export function aggregateWorkspaces(rows, liveRows, { limit = 500, inactive = new Set() } = {}) {
  const cap = clampLimit(limit);
  const inactiveKeys = new Set();
  for (const raw of inactive instanceof Set ? inactive : Array.isArray(inactive) ? inactive : []) {
    const normalized = normalizeWorkspacePath(raw);
    if (normalized) inactiveKeys.add(normalized);
  }
  /** @type {Map<string, {path:string,name:string,sessions:number,live:number,lastUsedMs:number,exists:boolean}>} */
  const groups = new Map();
  const groupFor = (workspacePath) => {
    let g = groups.get(workspacePath);
    if (!g) {
      g = { path: workspacePath, name: workspaceName(workspacePath), sessions: 0, live: 0, lastUsedMs: 0, exists: true };
      groups.set(workspacePath, g);
    }
    return g;
  };
  const noteExists = (g, row) => {
    if (row?.cwdExists === false) g.exists = false;
  };

  for (const row of Array.isArray(rows) ? rows : []) {
    const workspacePath = normalizeWorkspacePath(row?.cwd);
    if (!workspacePath) continue; // 空 cwd：不知道属于哪个工作区，不入表（也不造假路径）
    const g = groupFor(workspacePath);
    g.sessions += 1;
    noteExists(g, row);
    const ms = toMs(row?.updatedAt, row?.updatedAtMs);
    if (ms > g.lastUsedMs) g.lastUsedMs = ms;
  }
  for (const live of Array.isArray(liveRows) ? liveRows : []) {
    const workspacePath = normalizeWorkspacePath(live?.cwd);
    if (!workspacePath) continue;
    const g = groupFor(workspacePath);
    g.live += 1;
    noteExists(g, live);
    const ms = toMs(live?.updatedAt, live?.updatedAtMs, live?.lastActivity, live?.lastActivityMs);
    if (ms > g.lastUsedMs) g.lastUsedMs = ms;
  }

  const all = [...groups.values()].sort((a, b) => {
    if (a.lastUsedMs !== b.lastUsedMs) return b.lastUsedMs - a.lastUsedMs;
    if (a.path === b.path) return 0;
    return a.path < b.path ? -1 : 1;
  });
  const total = all.length;
  const workspaces = all.slice(0, cap).map((g) => ({
    path: g.path,
    name: g.name,
    sessions: g.sessions,
    live: g.live,
    lastUsedAt: g.lastUsedMs > 0 ? new Date(g.lastUsedMs).toISOString() : null,
    inactive: inactiveKeys.has(g.path),
    exists: g.exists !== false,
  }));
  return { workspaces, total, truncated: total > workspaces.length };
}
