import fs from "node:fs";
import path from "node:path";
import { findSession, parentSessionIdOf, piParentOf } from "./sessions-index.mjs";
import { MAX_LINEAGE_DEPTH, hubParentOf } from "./handoff-lineage.mjs";
import {
  ACTIVE_DIR,
  STATUS_FILE,
  TERMINAL_STATES,
  UUID_ANY,
  UUID_NAME,
  currentBoot,
  failureReasonOf,
  firstStep,
  isVersioned,
  isWorkflowContainer,
  oneLine,
  provablyDead,
  recheckVerdict,
  resetBootCache,
  runState,
  runsRoot,
  sessionIdFromStatus as decodeSessionIdFromStatus,
  stepSessionFileCandidates,
  workflowChildRunIds,
} from "./plugin-boundary/index.mjs";

export { runsRoot };

/**
 * 子代理 run 的只读计数（V1 徽标「N 个（活跃 M）」的唯一服务端真源）。
 *
 * 真源与取舍（读数见 `docs/archive/r7-subagent-panel/DESIGN.md` §1 Q1/Q2）：
 *   - 累计 N：父会话 `.jsonl` 里 `subagent` toolResult 提到的 runId（1.08 MB / 1.7 ms），
 *     再用 `<runDir>/status.json.sessionId` 复核归属。**不 listdir 插件 run 根**
 *     （本机 2700+ 兄弟目录 / 71 MB status.json），也不碰单条 4 MB 的事件流文件（里面也没有状态）。
 *   - 活跃 M：`<runsRoot>/<活跃 marker 目录>` 的 marker（0 字节占位文件，文件名就是 runId；
 *     同目录的 `tool-calls/` 子目录不是 marker），只读这几份 `status.json`。
 *   - 判死：`status.json` 的 `pid` + `bootId` + `/proc/<pid>`。marker 年龄**不是**心跳
 *     （插件只在状态转移时重写 marker），所以年龄一律不参与判断。`pid`/`bootId` 是插件私有字段：
 *     缺失或读不到 `/proc` 时一律**不**判定死、不抛错、不把 run 当不存在。
 *   - 版本：形状版本字段 === 3 按 v3 形状读；**缺失/非数字/其它值**不解析任何
 *     版本相关字段（包括 `pid`/`bootId`：既不判死也不判活），只信跨版本稳定的 `state` 值域
 *     （`running|complete|failed|partial|paused|stopped|rejected`），值域外 → `unknown`；
 *     这类 run 在 `degraded.unversioned` 里计数（不猜旧/新 schema）。
 *   - 归属：`status.json.sessionId` 可能是**相对路径**（实测 541/2710 条是 `.pi/sessions/...`），
 *     先按同一份 `status.json.cwd` 拼成绝对，再用 `sessions-index.mjs` 的同一口径取会话 id。
 *   - workflow 容器去重：一次 workflow 调用会落成「容器 run（`mode:"workflow"`，无
 *     形状版本字段/`turnCount`，pid 是父 pi 进程）+ 每个 child 一个真实 run」两份
 *     `status.json`。容器只是批处理壳，**不作为独立 agent 计数/展示**：把它引用的真实子 runId
 *     （`workflowChildren.children[].runId`、`steps[].runId`）并入候选集，再按同一套归属/判活/状态
 *     规则逐子 run 处理。容器引用的子 run 在磁盘上全无落点（无 status.json 也无 run 目录）时，
 *     保留容器本身 1 条降级条目（不丢数据、不猜）。
 *
 * 私有格式解码已下沉到边界 `plugin-boundary/subagent-runs-compat.mjs`；本模块只保留策略与血缘
 * （归属/sessionRoot 前缀越界拒绝/缓存 TTL/limit/响应形状/子会话索引）。
 * 本模块纯读：不 spawn、不写文件、不发网络请求；所有路径都可用 `PI_SUBAGENT_RUNS_DIR` 覆盖
 * （测试必须靠它指到夹具，绝不读真实目录）。
 */

/** 同 session 的去抖窗口：多端同时轮询 5 s 一次，1 s 内的重复请求复用同一快照。 */
const SNAPSHOT_TTL_MS = 1000;

/**
 * 还能 steer 的 run 状态：插件侧门限是「只有 running/queued 能 steer，终态请走 `subagent_resume`」
 * （`docs/tool-reference.md`）。`POST /v1/subagents/:runId/steer` 用它判 `409 not_alive`，
 * 与 `alive` 一起构成同一道门。
 */
export const STEERABLE_RUN_STATES = new Set(["running", "queued"]);

function statOrNull(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

/** `status.json` 解析缓存：按 mtime+size 失效；不存在/坏 JSON 缓存成 null（不许 500）。 */
const statusCache = new Map();
function readStatus(file) {
  const stat = statOrNull(file);
  if (!stat) {
    statusCache.delete(file);
    return null;
  }
  const hit = statusCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.status;
  let status = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object") status = parsed;
  } catch {
    status = null; // 损坏/写了一半：降级为未知状态
  }
  statusCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, status });
  return status;
}

/** 父会话 `.jsonl` → 它启动过的 runId 候选（按 mtime+size 缓存整份解析结果）。 */
const sessionCache = new Map();
function sessionRunIds(file) {
  const stat = statOrNull(file);
  if (!stat) return [];
  const hit = sessionCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.runIds;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const ids = new Set();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // 半行丢弃
    }
    if (rec?.type !== "message") continue;
    const message = rec.message;
    if (message?.role !== "toolResult" || message.toolName !== "subagent") continue;
    // 三种真实回执都提到 runId：启动回执 `Async workflow [<id>]`、状态清单 `- <id> running`、
    // 还有 steer/resume 回执。放宽到「整段里的 UUID」，归属由 status.json 复核（mission id、
    // steer 请求 id 都没有 run 目录，会被复核这一步滤掉）。
    const body = Array.isArray(message.content)
      ? message.content.map((block) => (block?.type === "text" ? block.text : "")).join("\n")
      : String(message.content ?? "");
    for (const found of body.match(new RegExp(UUID_ANY.source, "gi")) ?? []) ids.add(found.toLowerCase());
  }
  const runIds = [...ids];
  sessionCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, runIds });
  return runIds;
}

/** 活跃 marker 目录里的 runId（只 listdir 这一层索引目录，永不 listdir run 根）。 */
function activeMarkerRunIds(root) {
  const dir = path.join(root, ACTIVE_DIR);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return []; // 插件没建这个目录（没有活跃 run）⇒ 空集，不报错
  }
  const out = [];
  for (const name of names) {
    if (!UUID_NAME.test(name)) continue; // `tool-calls/`、残留临时文件等
    const stat = statOrNull(path.join(dir, name));
    if (!stat?.isFile()) continue;
    out.push(name.toLowerCase());
  }
  return out;
}

/** `status.json.sessionId` → hub 会话 id（路径解析在边界，会话 id 口径由 sessions-index 注入）。 */
function sessionIdFromStatus(status) {
  return decodeSessionIdFromStatus(status, parentSessionIdOf);
}

function runDirExists(root, runId) {
  const stat = statOrNull(path.join(root, runId));
  return Boolean(stat?.isDirectory());
}

/** 缓存键：同一份会话 + 同一个 run 根。 */
function snapshotKey(sessionFile, root) {
  return `${root}\u0000${sessionFile}`;
}
const snapshotCache = new Map();

/**
 * 会话的子代理计数。
 * @param {string} sessionFile 父会话 `.jsonl` 绝对路径（`findSession()` 的 `entry.file` 或 `live.sessionFile`）
 * @param {{root?:string, force?:boolean}} [opts]
 * @returns {{session:string|null, total:number, active:number, states:Record<string,number>, degraded:{unversioned:number}}}
 *   `total` = 本会话直接子代理的 run 数（jsonl 提到 ∪ 本会话的活跃 marker，按 runId 去重）；
 *   `active` = 其中活跃 marker 索引仍挂着 marker 且没有被判死的（stale marker 只降级 `state`，不从 `total` 除名）；
 *   `states` = 状态直方图（`running`/`complete`/`failed`/…/`unknown`）；
 *   `degraded.unversioned` = `total` 里形状版本字段不是 3 的 run 数（只信 `state` 值域的那批）。
 */
export function subagentSummary(sessionFile, opts = {}) {
  const root = opts.root ?? runsRoot();
  const key = snapshotKey(sessionFile, root);
  const now = Date.now();
  let hit = opts.force ? null : snapshotCache.get(key);
  if (!hit || now - hit.at >= SNAPSHOT_TTL_MS) {
    hit = { at: now, ...buildSummary(sessionFile, root) };
    snapshotCache.set(key, hit);
  }
  const out = cloneSummary(hit.value);
  if (opts.agents) {
    // V2：展开列表（`&agents=1&limit=`）。agent 条目从同一份快照派生，**不额外碰磁盘**；
    // `limit` 只切返回数组，缓存里始终是完整列表（同 session 1 s 内多端不同 limit 复用同一快照）。
    const limit = normalizeAgentLimit(opts.limit);
    // 子会话身份**只在这条分支**解析（V1 计数路径一律不碰磁盘读头行）：解析不到就是 null，不猜。
    out.agents = hit.agents.slice(0, limit).map((entry) => ({
      ...entry,
      childSessionId: childSessionOf(sessionFile, entry.runId, { root })?.childSessionId ?? null,
    }));
    out.truncated = hit.agents.length > limit;
    out.source = "index";
    out.scannedAt = new Date().toISOString();
  }
  return out;
}

/**
 * 全量（**未截断**）子会话映射：供 hub 的 `childSessions` 索引登记用。
 * 必须取完整快照而不是按 `limit` 截断后的 `agents[]`：否则一端用较小 limit（如徽标 limit=1/20）
 * 请求时，落在截断线外的 run 会被当成「已消失」从索引删掉，另一端已打开的只读详情/历史随即 404。
 * 每个 runId 仍走 `childSessionOf`（UUID 形状门 + 越界前缀校验 + 头行校验 + 缓存）。
 * @param {string} sessionFile
 * @param {{root?:string, force?:boolean}} [opts]
 * @returns {Array<{runId:string, resolved:{childSessionId:string,file:string,cwd:string|null,name:string|null}|null}>}
 */
export function subagentChildIndex(sessionFile, opts = {}) {
  const root = opts.root ?? runsRoot();
  const key = snapshotKey(sessionFile, root);
  const now = Date.now();
  let hit = opts.force ? null : snapshotCache.get(key);
  if (!hit || now - hit.at >= SNAPSHOT_TTL_MS) {
    hit = { at: now, ...buildSummary(sessionFile, root) };
    snapshotCache.set(key, hit);
  }
  return hit.agents.map((entry) => ({
    runId: entry.runId,
    resolved: childSessionOf(sessionFile, entry.runId, { root }),
  }));
}

/**
 * 子会话文件（`<父会话 sessionRoot>/<childRunId>/run-0/session.jsonl`）的**按需**解析。
 *
 * 真源只有一个：`<runDir>/status.json` 的 `steps[].sessionFile`（插件落的绝对路径）。口径：
 *   - 必须 `path.resolve` 后落在**父会话 sessionRoot** 之内，否则视同没有：
 *     不猜、也不去读父会话目录之外的文件（那是越界读）。sessionRoot 的实测口径是
 *     **父会话文件名去掉 `.jsonl`** 后的兄弟目录（`status.json.sessionRoot` 与真机样本都如此：
 *     `…_<id>.jsonl` 与 `…_<id>/<childRunId>/run-0/session.jsonl` 同级共存）。
 *   - 一个 run 可能有多个 step：候选由边界模块提取，逐个试，取第一个**能解析出子会话**的。
 *   - 子会话 id 只读该文件**头行**的 `id`（正文一律不读；`cwd`/`name` 同理只取头行）。
 *   - 文件不存在/头行坏/没有 `id` ⇒ null（调用方按「没有子会话」处理，不给客户端猜的机会）。
 *
 * 结果按 `file` 的 mtime+size 缓存：同一 runId 在 1 s 快照窗口内反复调用只 stat 一次，不重复读头行。
 * @param {string} parentFile 父会话 `.jsonl` 绝对路径
 * @param {string} runId 子代理 runId（`status.json` 所在目录名）
 * @param {{root?:string}} [opts]
 * @returns {{childSessionId:string, file:string, cwd:string|null, name:string|null}|null}
 */
export function childSessionOf(parentFile, runId, opts = {}) {
  if (typeof parentFile !== "string" || !path.isAbsolute(parentFile)) return null;
  // runId 是路径段：只认 UUID 形状，别的一律不拼路径（`../` 之类的越界尝试直接不成立）。
  if (typeof runId !== "string" || !UUID_NAME.test(runId)) return null;
  const root = opts.root ?? runsRoot();
  const statusFile = path.join(root, runId, STATUS_FILE);
  const status = readStatus(statusFile);
  const candidates = stepSessionFileCandidates(status);
  // 允许子会话文件落在当前会话或任一祖先会话的 sessionRoot 内（显式 fork 后仍能打开旧 run 的子会话）；
  // 仍强制 path.resolve 后的前缀匹配 + UUID runId，越界一律视同没有子会话（不读父目录之外的文件）。
  const roots = sessionAncestry(parentFile).roots;
  // 相对 `sessionFile`（真机样本里没出现过）按 status.json 的 cwd 拼；拼不出就按 status.json 所在目录。
  const base = typeof status?.cwd === "string" && path.isAbsolute(status.cwd) ? status.cwd : path.dirname(statusFile);
  for (const raw of candidates) {
    const file = path.resolve(base, raw);
    if (!roots.some((prefix) => file.startsWith(prefix))) continue; // 越出当前/祖先 sessionRoot：视同没有子会话
    const child = readChildHead(file);
    if (child) return child;
  }
  return null;
}

/** 父会话 `.jsonl` → 它的 sessionRoot（子会话目录的容器）：去掉 `.jsonl` 后的同名兄弟目录。 */
function sessionRootOf(parentFile) {
  const resolved = path.resolve(parentFile);
  return resolved.endsWith(".jsonl") ? resolved.slice(0, -".jsonl".length) : resolved;
}

/** 会话文件头行 `parentSession`（父会话文件绝对路径；pi 的 fork/handoff 写）。按 mtime+size 缓存。 */
const parentHeadCache = new Map();
function readParentSessionFile(file) {
  const stat = statOrNull(file);
  if (!stat?.isFile()) {
    parentHeadCache.delete(file);
    return null;
  }
  const hit = parentHeadCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
  let value = null;
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.allocUnsafe(Math.min(CHILD_HEAD_BYTES, stat.size));
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = JSON.parse(buf.subarray(0, read).toString("utf8").split("\n", 1)[0]);
    if (head?.type === SESSION_HEAD_TYPE && typeof head.parentSession === "string" && head.parentSession) {
      value = head.parentSession;
    }
  } catch {
    value = null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 关不掉 fd 不影响结论 */
      }
    }
  }
  parentHeadCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

/**
 * 当前会话及其祖先链（显式 fork/handoff 的子会话仍归属父会话的 run / 子会话目录）：
 * - 父边来源：hub `handoffs.json`（`hubParentOf`，fork/handoff 路由写）优先，其次 pi 会话头
 *   `parentSession`；更深的祖先文件未知时经 pi 派生索引（`piParentOf`）+ `findSession` 找回；
 * - 深度上限 `MAX_LINEAGE_DEPTH` + `seen` 防环；
 * - 返回 `{ids:Set<string>, roots:string[]}`：`ids` = 当前 id + 所有祖先 id（run 归属用）；
 *   `roots` = 当前与祖先 sessionRoot 前缀（以 path.sep 结尾，子会话路径边界用）。
 * @param {string} sessionFile
 * @returns {{ids:Set<string>, roots:string[]}}
 */
function sessionAncestry(sessionFile) {
  const ids = new Set();
  const roots = [];
  const seen = new Set();
  let node = {
    id: parentSessionIdOf(sessionFile),
    file: typeof sessionFile === "string" && path.isAbsolute(sessionFile) ? sessionFile : null,
  };
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth += 1) {
    if (!node || (!node.id && !node.file)) break;
    if (node.id) {
      if (seen.has(node.id)) break;
      seen.add(node.id);
      ids.add(node.id);
    }
    if (node.file) {
      const prefix = `${sessionRootOf(node.file)}${path.sep}`;
      if (!roots.includes(prefix)) roots.push(prefix);
    }
    const hubParent = node.id ? (hubParentOf(node.id)?.parentId ?? null) : null;
    const headerParentFile = node.file ? readParentSessionFile(node.file) : null;
    const headerParentId = parentSessionIdOf(headerParentFile);
    const nextId = hubParent ?? headerParentId ?? (node.id && !node.file ? piParentOf(node.id) : null);
    let nextFile = headerParentFile && parentSessionIdOf(headerParentFile) === nextId ? headerParentFile : null;
    if (!nextFile && nextId) nextFile = findSession(nextId)?.file ?? null;
    if (!nextId && !nextFile) break;
    node = { id: nextId, file: nextFile };
  }
  return { ids, roots };
}

/** 头行读取上限：`id`/`cwd`/`name` 都在第一行，4 KB 绰绰有余（正文不读）。 */
const CHILD_HEAD_BYTES = 4096;
/** pi 会话 jsonl 的头行记录类型（`id`/`cwd`/`parentSession` 都在这一行）。 */
const SESSION_HEAD_TYPE = "session";
/** `file -> {mtimeMs, size, value}`：头行解析结果的 mtime 缓存。 */
const childHeadCache = new Map();

function readChildHead(file) {
  const stat = statOrNull(file);
  if (!stat?.isFile()) {
    childHeadCache.delete(file);
    return null;
  }
  const hit = childHeadCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
  let value = null;
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.allocUnsafe(Math.min(CHILD_HEAD_BYTES, stat.size));
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = JSON.parse(buf.subarray(0, read).toString("utf8").split("\n", 1)[0]);
    const id = typeof head?.id === "string" && head.id ? head.id : null;
    // 头行的记录类型必须是 SESSION_HEAD_TYPE（pi 的会话头行）且带 id：
    // 别把一份 artifact/别的 jsonl 冒充成会话。
    if (head?.type === SESSION_HEAD_TYPE && id) {
      value = {
        childSessionId: id,
        file,
        cwd: typeof head.cwd === "string" && head.cwd ? head.cwd : null,
        name: oneLine(head.name),
      };
    }
  } catch {
    value = null; // 头行缺失/被并发重写/不是 JSON：当作没有子会话
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 关不掉 fd 不影响结论 */
      }
    }
  }
  childHeadCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

/** `limit` 缺省 20、上限 100（路由层对非法值回 400；这里只做防御性夹取，不抛）。 */
export const DEFAULT_AGENT_LIMIT = 20;
export const MAX_AGENT_LIMIT = 100;
export function normalizeAgentLimit(value) {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value.trim());
  if (!Number.isInteger(value) || value <= 0) return DEFAULT_AGENT_LIMIT;
  return Math.min(value, MAX_AGENT_LIMIT);
}

/** 缓存里的值不能被调用方改到（`states`/`degraded` 都是对象）。 */
function cloneSummary(value) {
  return { ...value, states: { ...value.states }, degraded: { ...value.degraded } };
}

/**
 * 本会话（含祖先链）认领的 run 集合 + 每个 run 的 status/marker/owner。
 * `buildSummary`（面板计数）与 `captureSubagentHandoff`（重启前交接采集）共用同一份归属/
 * 容器展开口径，避免出现第二份「哪些 run 算本会话的」规则。
 * `owner` = `status.json.sessionId` 解析出的归属会话 id（解析不出是 null）；`steerable` 的
 * 判定要用它区分「当前会话直接拥有」与「祖先血缘可见」——二者都进 runs（展示/计数），
 * 但只有前者可操作（`POST /v1/subagents/:runId/steer`）。`overBudget`（可选）：采集期传
 * `() => 已超时`，在展开/认领循环的每一步检查预算，命中即提前返回已有结果并置
 * `truncated:true`（防单会话采集 overshoot 挤占重启 SIGTERM 窗口）。
 * @param {string} sessionFile
 * @param {string} root
 * @param {(() => boolean)|null} [overBudget]
 * @returns {{runs: Map<string, {status: any|null, marker: boolean, owner: string|null}>, boot: {id: string|null, hasProc: boolean}, truncated: boolean}}
 */
function collectSessionRuns(sessionFile, root, overBudget = null) {
  const exceeded = typeof overBudget === "function" ? () => overBudget() === true : () => false;
  const session = parentSessionIdOf(sessionFile);
  // 展示/计数范围 = 当前会话 + 祖先链（显式 fork/handoff 出的新分支仍看得到父会话发起的 run；
  // 子代理插件自己的 succession 继承链只在进程内，这里按落盘血缘补上可见性——**不**代表可 steer，
  // 可操作性由 buildSummary 的 steerable 按「归属会话是否当前会话」单独判定）。
  const ancestry = sessionAncestry(sessionFile);
  const owns = (owner) => owner === null || ancestry.ids.has(owner);
  const boot = currentBoot();
  const markerIds = activeMarkerRunIds(root);
  /** runId -> {status:object|null, marker:boolean, owner:string|null}；只装本会话（含祖先链）的 run。 */
  const runs = new Map();

  // 候选集 = jsonl 提到的 ∪ workflow 容器引用的真实子 run（BFS，允许容器套容器）。
  // 容器本身不进 runs：只是「批处理壳」，计数/展示都以引用的真实子 run 为准。
  const claimed = new Set();
  const queue = [];
  const claim = (runId) => {
    if (claimed.has(runId)) return;
    claimed.add(runId);
    queue.push(runId);
  };
  for (const runId of sessionRunIds(sessionFile)) claim(runId);
  /** 容器 runId -> 它引用的真实子 runId 列表。 */
  const containerChildren = new Map();
  let truncated = false;
  const expandContainers = () => {
    while (queue.length > 0) {
      if (exceeded()) {
        truncated = true;
        return;
      }
      const runId = queue.shift();
      const status = readStatus(path.join(root, runId, STATUS_FILE));
      if (!status || !isWorkflowContainer(status)) continue;
      // 归属不成立的容器（别的会话跑的 workflow）不认领它的子 run。
      if (!owns(sessionIdFromStatus(status))) continue;
      const childIds = workflowChildRunIds(status, runId);
      containerChildren.set(runId, childIds);
      for (const id of childIds) claim(id);
    }
  };
  expandContainers();
  // marker 里也可能出现本会话的容器（running 期）：同样展开它的子 run，但不把容器当条目。
  // `sessionId` 拼不出归属的 marker 只接受 jsonl 已认领的（那条路径已由上面的 BFS 覆盖）。
  if (!truncated) {
    for (const runId of markerIds) {
      if (exceeded()) {
        truncated = true;
        break;
      }
      if (containerChildren.has(runId)) continue;
      const status = readStatus(path.join(root, runId, STATUS_FILE));
      if (!status || !isWorkflowContainer(status)) continue;
      const owner = sessionIdFromStatus(status);
      if (owner === null || !owns(owner)) continue;
      const childIds = workflowChildRunIds(status, runId);
      containerChildren.set(runId, childIds);
      for (const id of childIds) claim(id);
    }
  }
  if (!truncated) expandContainers();
  // 容器在磁盘上一个落点子 run 都没有（无 status.json 也无 run 目录）⇒ 保留容器本身 1 条降级条目。
  const degradedContainers = new Set();
  for (const [runId, childIds] of containerChildren) {
    if (!childIds.some((childId) => runDirExists(root, childId))) degradedContainers.add(runId);
  }
  const skipsContainer = (runId, status) =>
    isWorkflowContainer(status) && containerChildren.has(runId) && !degradedContainers.has(runId);

  for (const runId of claimed) {
    if (exceeded()) {
      truncated = true;
      break;
    }
    const status = readStatus(path.join(root, runId, STATUS_FILE));
    if (status) {
      // 归属真源：status.json.sessionId 的 basename 去 <ISO>_ 前缀 = hub 会话 id（相对路径按 cwd 拼绝对）。
      // jsonl 里只是「被引用」的别的会话 run（状态清单、steer 回执）在这一步滤掉。
      const owner = sessionIdFromStatus(status);
      if (!owns(owner)) continue;
      if (skipsContainer(runId, status)) continue;
      runs.set(runId, { status, marker: false, owner });
      continue;
    }
    // status.json 缺失/损坏：只有在 run 目录真的存在时才留下（mission id / 请求 id 没有目录），
    // 归属只能靠「本会话 jsonl 提到过」这条一手证据（owner 无从确认 ⇒ null，不可 steer）。
    if (runDirExists(root, runId)) runs.set(runId, { status: null, marker: false, owner: null });
  }

  if (!truncated) {
    for (const runId of markerIds) {
      if (exceeded()) {
        truncated = true;
        break;
      }
      const status = readStatus(path.join(root, runId, STATUS_FILE));
      if (status) {
        const owner = sessionIdFromStatus(status);
        if (owner === null) {
          // sessionId 拼不成绝对路径（相对路径且没 cwd）：只接受本会话 jsonl 已经认领的。
          const known = runs.get(runId);
          if (!known) continue;
          known.marker = true;
          continue;
        }
        if (!owns(owner)) continue;
        if (skipsContainer(runId, status)) continue;
        runs.set(runId, { status, marker: true, owner });
        continue;
      }
      const known = runs.get(runId);
      if (!known) continue; // marker 有、status 坏、jsonl 也没提过 ⇒ 归属无从判断，不猜
      known.marker = true;
    }
  }
  return { runs, boot, truncated };
}

function buildSummary(sessionFile, root) {
  const session = parentSessionIdOf(sessionFile);
  const { runs, boot } = collectSessionRuns(sessionFile, root);

  const states = {};
  let active = 0;
  let unversioned = 0;
  const agents = [];
  for (const [runId, { status, marker, owner }] of runs) {
    const state = runState(status, boot);
    states[state] = (states[state] ?? 0) + 1;
    if (status && !isVersioned(status)) unversioned += 1;
    const alive = marker && !provablyDead(status, boot);
    if (alive) active += 1;
    const ownerSessionId = typeof owner === "string" && owner ? owner : null;
    // 保守的归属判定（不是「同进程 succession」的完整推断）：子代理插件的 run ownership 只认
    // 同进程 succession 链，hub handoff 会新 spawn pi 并停旧进程 ⇒ 跨进程不继承 ownership，且
    // 插件没有受支持的跨进程继承入口。hub 无从确认同进程 succession，只能用它确实能从落盘确认
    // 的一手证据：status.json.sessionId 解析出的归属会话 id 是否 == 当前会话 id。祖先（fork/handoff）
    // 或其他会话拥有的 run 仍可展示/计数，但可操作性一律 false；owner 缺失/解析不出同样 false（不猜）。
    // 终态/非 running 仍由 alive/state 门与 409 not_alive 单独拦，不在这里混判。
    const steerable = ownerSessionId !== null && ownerSessionId === session;
    agents.push(agentEntry(runId, status, state, alive, { steerable, ownerSessionId }));
  }
  agents.sort(compareAgents);
  const sorted = {};
  for (const name of Object.keys(states).sort()) sorted[name] = states[name];
  return {
    value: { session, total: runs.size, active, states: sorted, degraded: { unversioned } },
    agents,
  };
}

function numberOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/** 时间戳字段：真源是 ms 数字（`startedAt`/`lastUpdate`）；也容忍 ISO 字符串，读不出来 → null。 */
function msOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isoOrNull(ms) {
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * V2 面板的一行。字段口径：`label`/`agent` 取第一个 step（真机 `steps[0]` 是最外层执行体），
 * `toolCount`/`turnCount` 缺失 → null（不许填 0 冒充「调用过 0 次」）；
 * `durationMs` = `lastUpdate`（无则 `lastActivityAt`）− `startedAt`，缺失 → null。
 * 状态与徽标同一套 `runState()` 判据，`unknown` 原样给出（客户端显示「状态未知」）。
 */
function agentEntry(runId, status, state, alive, ownership = {}) {
  const step = firstStep(status);
  const startedAt = msOrNull(status?.startedAt);
  const lastAt = msOrNull(status?.lastUpdate) ?? msOrNull(status?.lastActivityAt);
  const durationMs = startedAt !== null && lastAt !== null ? Math.max(0, lastAt - startedAt) : null;
  return {
    runId,
    // 只增字段：`steps.length`（一个 run 可能多 step：执行体 + 复核体），缺 status.json ⇒ 0
    stepCount: Array.isArray(status?.steps) ? status.steps.length : 0,
    label: oneLine(step?.label ?? status?.label ?? status?.title ?? null),
    agent: oneLine(step?.agent ?? status?.agent ?? null),
    state,
    toolCount: numberOrNull(status?.toolCount ?? step?.toolCount),
    turnCount: numberOrNull(status?.turnCount),
    durationMs,
    startedAt: isoOrNull(startedAt),
    lastActivityAt: isoOrNull(lastAt),
    failureReason: failureReasonOf(status, state),
    alive,
    // 只增字段：`steerable` = 当前会话对这条 run 有直接归属（能否投子代理 steer 命令的归属前置；
    // 仍受 alive/state 与 caps 约束）；`ownerSessionId` = 落盘可确认的归属会话 id（看不出是 null）。
    steerable: ownership.steerable === true,
    ownerSessionId: ownership.ownerSessionId ?? null,
  };
}

/**
 * 单条 run 的动作面（D27 第 4 条 additive 过渡形状）：服务端统一算出 `actions` + `actionsReason`，
 * 客户端不再自己拼 alive/state/steerable/caps 规则（旧字段 `steerable`/`caps` 仍原样保留）。
 * 拒绝码复用 `POST /v1/subagents/:runId/steer` 的 409 集合，判定顺序与路由一致：
 * `not_steerable`（归属）→ `not_alive`（alive/终态）→ `server_no_steer`（通道能力）→ `ok`。
 * @param {any} agent `agentEntry` 的形状（读 alive/state/steerable）
 * @param {boolean} steerCapability 通道可用且父会话持有写权（与 409 server_no_steer 同一判据）
 * @returns {{actions: string[], actionsReason: string}}
 */
export function agentActions(agent, steerCapability) {
  if (agent?.steerable !== true) return { actions: [], actionsReason: "not_steerable" };
  if (agent?.alive !== true || !STEERABLE_RUN_STATES.has(String(agent?.state))) {
    return { actions: [], actionsReason: "not_alive" };
  }
  if (steerCapability !== true) return { actions: [], actionsReason: "server_no_steer" };
  return { actions: ["steer"], actionsReason: "ok" };
}

/** 排序：活着的在前；同组按最近活动降序（没有时间戳的排后），最后按 runId 稳定定序。 */
function compareAgents(a, b) {
  if (a.alive !== b.alive) return a.alive ? -1 : 1;
  const at = a.lastActivityAt ? Date.parse(a.lastActivityAt) : Number.NEGATIVE_INFINITY;
  const bt = b.lastActivityAt ? Date.parse(b.lastActivityAt) : Number.NEGATIVE_INFINITY;
  if (at !== bt) return bt - at;
  return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
}

/** 重启前采集的同步 IO 总预算（ms）：SIGTERM 后 3 s 硬退，要给 writeState 留时间。 */
export const CAPTURE_IO_BUDGET_MS = 1200;
/** 采集要解析的父会话 `.jsonl` 大小上限（字节）：超限跳过该会话（不猜）。 */
export const CAPTURE_SESSION_JSONL_MAX_BYTES = 8 * 1024 * 1024;
/** 采集落盘条数上限（单会话）；完整清单在 interrupted.json，prompt 另有更小上限。 */
export const CAPTURE_HANDOFF_LIMIT = 12;
/** 复核后交给 prompt 的条数上限。 */
export const RECHECK_HANDOFF_LIMIT = 8;
/** 上游 `subagent_resume` 可续的状态（`docs/tool-reference.md`：paused/completed/failed；stopped 不可）。 */
const RESUMABLE_STATES = new Set(["paused", "failed", "complete", "completed"]);

/** 采集条目有没有保存的子会话文件：任一 step.sessionFile 存在（只 stat，不读正文）；无法确定 ⇒ null。 */
function handoffHasSessionFile(status) {
  if (!status || typeof status !== "object") return null;
  const candidates = stepSessionFileCandidates(status);
  const cwd = typeof status.cwd === "string" && status.cwd ? status.cwd : null;
  let sawPath = false;
  for (const raw of candidates) {
    sawPath = true;
    const file = path.isAbsolute(raw) ? raw : cwd ? path.resolve(cwd, raw) : null;
    if (file && statOrNull(file)?.isFile()) return true;
  }
  return sawPath ? false : null;
}

function compareHandoffEntries(a, b) {
  const at = a.lastActivityAt ? Date.parse(a.lastActivityAt) : Number.NEGATIVE_INFINITY;
  const bt = b.lastActivityAt ? Date.parse(b.lastActivityAt) : Number.NEGATIVE_INFINITY;
  if (at !== bt) return bt - at;
  return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
}

/**
 * 条目是不是 workflow 来源：容器本身 `mode==="workflow"`，或展开后的 child 带
 * `status.parentWorkflowRunId` / `steps[].parentWorkflowRunId`（真机 child 的 `mode` 仍是
 * `"single"`，不派生的话 prompt 的 autoResume 硬性指引在真实主路径永不触发）。
 */
function isWorkflowDerived(status) {
  if (status?.mode === "workflow") return true;
  if (typeof status?.parentWorkflowRunId === "string" && status.parentWorkflowRunId) return true;
  const steps = Array.isArray(status?.steps) ? status.steps : [];
  return steps.some((step) => typeof step?.parentWorkflowRunId === "string" && step.parentWorkflowRunId);
}

function handoffModeOf(status) {
  if (isWorkflowDerived(status)) return "workflow";
  return typeof status?.mode === "string" && status.mode ? status.mode : null;
}

function captureHandoffEntry(runId, status, capState, root) {
  const step = firstStep(status);
  const startedAt = msOrNull(status?.startedAt);
  const lastAt = msOrNull(status?.lastUpdate) ?? msOrNull(status?.lastActivityAt);
  const statusFile = path.join(root, runId, STATUS_FILE);
  return {
    runId,
    state: capState,
    agent: oneLine(step?.agent ?? status?.agent ?? null),
    label: oneLine(step?.label ?? status?.label ?? status?.title ?? null),
    mode: handoffModeOf(status),
    stepCount: Array.isArray(status?.steps) ? status.steps.length : 0,
    startedAt: isoOrNull(startedAt),
    lastActivityAt: isoOrNull(lastAt),
    hasSessionFile: handoffHasSessionFile(status),
    statusFile: statOrNull(statusFile)?.isFile() ? statusFile : null,
    outputFile: typeof status?.outputFile === "string" && status.outputFile ? status.outputFile : null,
    artifactsDir: typeof status?.artifactsDir === "string" && status.artifactsDir ? status.artifactsDir : null,
    capturedAlive: true,
  };
}

/**
 * 重启前采集：本会话「此刻仍可能活跃」的 run（杀前主证据，不复用复核的终态口径）。
 * **未接线（D27 第 3 条）**：依赖插件私有 `status.json`，不恢复重启子代理交接；勿在 `admin.mjs`
 * 的 `captureInterrupted` 里恢复调用，也不宣称「已恢复重启交接」。
 * 只收 `alive === true && state ∉ TERMINAL_STATES`；`state === "unknown"` 保留（不猜死）；
 * **只写 `hasSessionFile`，绝不写 `resumable`**（`resumable` 只在重启后复核期算）。
 * `sessionFile` 不存在/为空 ⇒ 在任何活跃 marker 索引 listdir 之前短路返回空。
 * 不读 `events.jsonl`、不 listdir run 根、不碰别的会话 run。
 * @param {string} sessionFile
 * @param {{root?:string, limit?:number, now?:number|(() => number), budgetMs?:number}} [opts]
 * @returns {{items: any[], total: number, truncated: boolean, capHit: boolean}}
 */
export function captureSubagentHandoff(sessionFile, opts = {}) {
  const root = opts.root ?? runsRoot();
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : CAPTURE_HANDOFF_LIMIT;
  const budgetMs = Number.isFinite(opts.budgetMs) ? opts.budgetMs : CAPTURE_IO_BUDGET_MS;
  const empty = { items: [], total: 0, truncated: false, capHit: false };
  try {
    if (typeof sessionFile !== "string" || !path.isAbsolute(sessionFile)) return empty;
    const sessionStat = statOrNull(sessionFile);
    if (!sessionStat || !sessionStat.isFile() || sessionStat.size === 0) return empty;
    const clock = typeof opts.now === "function" ? opts.now : typeof opts.now === "number" && Number.isFinite(opts.now) ? () => opts.now : () => Date.now();
    const startedAtMs = clock();
    const overBudget = () => clock() - startedAtMs >= budgetMs;
    if (!(budgetMs > 0) || overBudget()) return { ...empty, capHit: true };
    if (sessionStat.size > CAPTURE_SESSION_JSONL_MAX_BYTES) return { ...empty, capHit: true };

    const { runs, boot, truncated: collectTruncated } = collectSessionRuns(sessionFile, root, overBudget);
    const items = [];
    let capHit = collectTruncated === true;
    for (const [runId, { status, marker }] of runs) {
      if (clock() - startedAtMs >= budgetMs) {
        capHit = true;
        break;
      }
      const capState = runState(status, boot);
      const captureAlive = marker && !provablyDead(status, boot);
      if (!captureAlive) continue;
      if (TERMINAL_STATES.has(String(capState).toLowerCase())) continue;
      items.push(captureHandoffEntry(runId, status, capState, root));
    }
    items.sort(compareHandoffEntries);
    const total = items.length;
    const truncated = total > limit;
    if (clock() - startedAtMs >= budgetMs) capHit = true;
    return { items: truncated ? items.slice(0, limit) : items, total, truncated, capHit };
  } catch {
    return empty; // 采集失败绝不向上抛（重启不能被它拖住）
  }
}

/**
 * 重启后二次判活（独立纯函数，与采集**不共用**「排除终态」过滤）：按 `runId` 直读
 * `<root>/<runId>/status.json`，不 listdir 活跃 marker 索引、不重解析会话 jsonl。
 * 终态条目原样保留并标 `verdict:"terminal"`（重启后 run 常被 stale reconciliation 改写成 `failed`）。
 * `resumable` 只在这里算：有保存会话文件 && state ∈ {paused,failed,complete,completed}；读不到/未知 ⇒ null。
 * @param {any[]} items 快照里的采集条目（至少带 `runId`）
 * **未接线（D27 第 3 条）**：依赖插件私有 `status.json`，不恢复重启子代理交接。
 * @param {{root?:string, now?:number|(() => number), limit?:number}} [opts]
 * @returns {{items: any[], total: number, truncated: boolean}}
 */
export function recheckSubagentHandoff(items, opts = {}) {
  const root = opts.root ?? runsRoot();
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : RECHECK_HANDOFF_LIMIT;
  const boot = currentBoot();
  const list = Array.isArray(items) ? items : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || typeof item.runId !== "string" || !UUID_NAME.test(item.runId)) continue;
    const status = readStatus(path.join(root, item.runId, STATUS_FILE));
    const { state, verdict } = recheckVerdict(status, boot);
    const observed = handoffHasSessionFile(status);
    const hasSession = item.hasSessionFile === true || observed === true ? true : item.hasSessionFile === false || observed === false ? false : null;
    const resumable = state !== "unknown" && hasSession !== null ? Boolean(hasSession && RESUMABLE_STATES.has(String(state).toLowerCase())) : null;
    out.push({ ...item, state, verdict, resumable });
  }
  const total = out.length;
  const truncated = total > limit;
  return { items: truncated ? out.slice(0, limit) : out, total, truncated };
}

/** 测试/诊断用：清掉两处进程内缓存（真实服务不需要）。 */
export function clearSubagentCaches() {
  statusCache.clear();
  sessionCache.clear();
  snapshotCache.clear();
  childHeadCache.clear();
  parentHeadCache.clear();
  resetBootCache();
}
