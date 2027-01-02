import fs from "node:fs";
import path from "node:path";
import { findSession, parentSessionIdOf, piParentOf } from "./sessions-index.mjs";
import { MAX_LINEAGE_DEPTH, hubParentOf } from "./handoff-lineage.mjs";
import {
  ACTIVE_DIR,
  STATUS_FILE,
  UUID_NAME,
  agentPanelFields,
  currentBoot,
  isVersioned,
  isWorkflowContainer,
  oneLine,
  provablyDead,
  receiptRunIdCandidates,
  resetBootCache,
  runState,
  runsRoot,
  sessionIdFromStatus as decodeSessionIdFromStatus,
  stepSessionFileBase,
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
  const runIds = receiptRunIdCandidates(text);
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
 * @param {{root?:string, force?:boolean, agents?:boolean, limit?:number}} [opts] limit 由 HTTP 入口校验。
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
    const limit = opts.limit ?? DEFAULT_AGENT_LIMIT;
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
  const base = stepSessionFileBase(status, statusFile);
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

/** 面板分页：路由校验 1..100，省略时返回前 20 条。 */
export const DEFAULT_AGENT_LIMIT = 20;
export const MAX_AGENT_LIMIT = 100;

/** 缓存里的值不能被调用方改到（`states`/`degraded` 都是对象）。 */
function cloneSummary(value) {
  return { ...value, states: { ...value.states }, degraded: { ...value.degraded } };
}

/**
 * 本会话（含祖先链）认领的 run 集合 + 每个 run 的 status/marker/owner。
 * 祖先的 run 可展示；只有本会话拥有的 run 才可引导。
 * @param {string} sessionFile
 * @param {string} root
 * @returns {{runs: Map<string, {status: any|null, marker: boolean, owner: string|null}>, boot: {id: string|null, hasProc: boolean}}}
 */
function collectSessionRuns(sessionFile, root) {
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
  const expandContainers = () => {
    while (queue.length > 0) {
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
  for (const runId of markerIds) {
    if (containerChildren.has(runId)) continue;
    const status = readStatus(path.join(root, runId, STATUS_FILE));
    if (!status || !isWorkflowContainer(status)) continue;
    const owner = sessionIdFromStatus(status);
    if (owner === null || !owns(owner)) continue;
    const childIds = workflowChildRunIds(status, runId);
    containerChildren.set(runId, childIds);
    for (const id of childIds) claim(id);
  }
  expandContainers();
  // 容器在磁盘上一个落点子 run 都没有（无 status.json 也无 run 目录）⇒ 保留容器本身 1 条降级条目。
  const degradedContainers = new Set();
  for (const [runId, childIds] of containerChildren) {
    if (!childIds.some((childId) => runDirExists(root, childId))) degradedContainers.add(runId);
  }
  const skipsContainer = (runId, status) =>
    isWorkflowContainer(status) && containerChildren.has(runId) && !degradedContainers.has(runId);

  for (const runId of claimed) {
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

  for (const runId of markerIds) {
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
  return { runs, boot };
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
    // fork / handoff 不转移子代理的写权；判活与运行状态另由动作入口校验。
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

function isoOrNull(ms) {
  return ms === null ? null : new Date(ms).toISOString();
}

/** V2 面板行：保留徽标状态、归属和对外形状，不直接透传插件字段。 */
function agentEntry(runId, status, state, alive, ownership = {}) {
  const fields = agentPanelFields(status, state);
  const { startedAtMs, lastActivityAtMs } = fields;
  return {
    runId,
    stepCount: fields.stepCount,
    label: fields.label,
    agent: fields.agent,
    state,
    toolCount: fields.toolCount,
    turnCount: fields.turnCount,
    durationMs: startedAtMs !== null && lastActivityAtMs !== null ? Math.max(0, lastActivityAtMs - startedAtMs) : null,
    startedAt: isoOrNull(startedAtMs),
    lastActivityAt: isoOrNull(lastActivityAtMs),
    failureReason: fields.failureReason,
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

/** 测试/诊断用：清掉两处进程内缓存（真实服务不需要）。 */
export function clearSubagentCaches() {
  statusCache.clear();
  sessionCache.clear();
  snapshotCache.clear();
  childHeadCache.clear();
  parentHeadCache.clear();
  resetBootCache();
}
