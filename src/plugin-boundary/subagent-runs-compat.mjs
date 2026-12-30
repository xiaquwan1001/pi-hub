/**
 * 子代理插件私有落盘格式的只读兼容解码（hub↔插件边界）。
 *
 * 这里只放「插件私有格式知识」的纯读函数（工具回执候选、`status.json`/`.active-runs` 布局、版本门、
 * pid/bootId 判死、state 值域、workflow 容器展开、面板字段、sessionId 路径解析、steps[].sessionFile
 * 候选和基准目录、steer 命令名）。**策略与血缘留在核心 `src/subagent-runs.mjs`**：
 *   - sessionRoot 前缀越界拒绝、归属/血缘（sessions-index/handoff-lineage 依赖）；
 *   - 快照缓存 TTL、limit、subagentSummary/agentEntry 形状、subagentChildIndex。
 *
 * 依赖限制：只用 node 内置模块；不 import 业务核心，不 spawn、不写文件、不发网络请求。
 * 缺失/损坏/读不到 `/proc` 一律保守降级（不抛错、不把 run 当不存在）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 单 run 状态文件名（插件私有布局）。 */
export const STATUS_FILE = "status.json";
/** 活跃 run marker 目录（0 字节文件，文件名=runId；同目录 `tool-calls/` 不是 marker）。 */
export const ACTIVE_DIR = ".active-runs";
/** 认识的 `status.json` 形状版本（`lifecycleArtifactVersion`）。 */
export const LIFECYCLE_VERSION = 3;
/** 当前内核 boot id 刷新窗口。 */
const BOOT_REFRESH_MS = 60_000;

/** 终态：不需要再证明进程还活着。 */
export const TERMINAL_STATES = new Set(["complete", "completed", "done", "failed", "error", "stopped", "cancelled", "canceled", "partial", "rejected"]);
/** 跨版本稳定的 `state` 值域；值域外 → unknown，不猜。 */
export const KNOWN_STATES = new Set(["running", "complete", "failed", "partial", "paused", "stopped", "rejected"]);
/** 失败态才带 `failureReason`。 */
const FAILURE_STATES = new Set(["failed", "error", "rejected"]);

const UUID_BODY = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const UUID_ANY = new RegExp(UUID_BODY, "gi");
export const UUID_NAME = new RegExp(`^${UUID_BODY}$`, "i");

/**
 * 父会话 JSONL 里的 subagent 工具回执 → 去重的 runId 候选（按首次出现顺序）。
 * 启动回执、状态清单和 steer/resume 回执都在正文中带 UUID，也可能夹杂 mission、请求等 ID。
 * 只提取候选，不确认 run 存在或归属；这些仍由核心复核。
 * @param {string} jsonl
 * @returns {string[]}
 */
export function receiptRunIdCandidates(jsonl) {
  if (typeof jsonl !== "string") return [];
  const ids = new Set();
  const pattern = new RegExp(UUID_ANY.source, "gi");
  for (const line of jsonl.split("\n")) {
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
    const body = Array.isArray(message.content)
      ? message.content.map((block) => (block?.type === "text" ? block.text : "")).join("\n")
      : String(message.content ?? "");
    for (const found of body.match(pattern) ?? []) ids.add(found.toLowerCase());
  }
  return [...ids];
}

/** 子代理 steer 命令名（插件注册的斜杠命令；hub 只把它当通道前提与报文前缀）。 */
export const SUBAGENTS_STEER_COMMAND = "subagents-steer";

/**
 * run 根目录：`PI_SUBAGENT_RUNS_DIR`（测试/多实例）> 插件私有缓存布局。
 * 每次调用现读 env（不是 import 期常量）：测试可以在同一进程里换两个根。
 * @returns {string}
 */
export function runsRoot() {
  const fromEnv = process.env.PI_SUBAGENT_RUNS_DIR;
  if (fromEnv) return fromEnv;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join(os.homedir(), ".cache", "pi-tmp", `pi-subagents-uid-${uid}`, "async-subagent-runs");
}

/** 当前内核的 boot id（判 `status.json.bootId` 是否上一次开机残留）。读不到 → null（跳过核对）。 */
let bootCache = { at: 0, id: null, hasProc: false };
export function currentBoot() {
  const now = Date.now();
  if (now - bootCache.at < BOOT_REFRESH_MS) return bootCache;
  const hasProc = fs.existsSync("/proc");
  let id = null;
  try {
    id = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    id = null;
  }
  bootCache = { at: now, id, hasProc };
  return bootCache;
}

/** 测试/诊断用：清掉 boot 刷新缓存。 */
export function resetBootCache() {
  bootCache = { at: 0, id: null, hasProc: false };
}

/** `/proc/<pid>` 判活：true/false 确定，null = 没法核（没有 pid 字段）。 */
export function pidAlive(pid, boot) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (boot.hasProc) return fs.existsSync(`/proc/${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM"; // 有权限限制时进程存在但不可见
  }
}

/** 终态判断（大小写不敏感）。 */
export function isTerminalStatus(status) {
  const raw = typeof status?.state === "string" ? status.state.toLowerCase() : "";
  return raw ? TERMINAL_STATES.has(raw) : false;
}

/** 认得的 v3 形状？否则不解析任何版本相关字段（`pid`/`bootId` 都不看）。 */
export function isVersioned(status) {
  return status?.lifecycleArtifactVersion === LIFECYCLE_VERSION;
}

/**
 * 非终态 run 的「已确定死了」判据：pid 已不在，或 bootId 与当前内核不符（重启过）。
 * `pid`/`bootId` 是插件私有字段：缺失、读不到 `/proc`、版本不认得时一律 false（不猜死）。
 */
export function provablyDead(status, boot) {
  if (!status || isTerminalStatus(status)) return false;
  if (!isVersioned(status)) return false;
  if (pidAlive(status.pid, boot) === false) return true;
  if (status.bootId && boot.id && status.bootId !== boot.id) return true;
  return false;
}

/** bootId 核得上（字段缺失或本机读不到 boot_id 时不拦）。 */
export function bootMatches(status, boot) {
  if (!status.bootId || !boot.id) return true;
  return status.bootId === boot.id;
}

/**
 * 一个 run 对外报的状态：
 *  - v3 形状：终态原样透传；非终态必须有活着正证据（pid + bootId），否则 `unknown`；
 *  - 版本不认得：不解析版本字段，只信 `state` 跨版本值域；值域外 → `unknown`。
 */
export function runState(status, boot) {
  if (!status) return "unknown";
  const raw = typeof status.state === "string" && status.state ? status.state : null;
  if (!raw) return "unknown";
  const state = raw.toLowerCase();
  if (!isVersioned(status)) return KNOWN_STATES.has(state) ? raw : "unknown";
  if (TERMINAL_STATES.has(state)) return raw;
  return pidAlive(status.pid, boot) === true && bootMatches(status, boot) ? raw : "unknown";
}

/**
 * `status.json.sessionId` → 会话 id（路径解析规则是插件私有的；`resolveSessionId` 由核心注入
 * `sessions-index` 的同一口径函数，边界不 import 业务核心）。
 * 相对路径按同一份 `status.cwd` 拼绝对；拼不出来 → null（不猜）。
 * @param {any} status
 * @param {(file: string) => string|null} resolveSessionId
 * @returns {string|null}
 */
export function sessionIdFromStatus(status, resolveSessionId) {
  const raw = status?.sessionId;
  if (typeof raw !== "string" || !raw) return null;
  if (path.isAbsolute(raw)) return resolveSessionId(raw);
  const cwd = typeof status.cwd === "string" && status.cwd ? status.cwd : null;
  if (!cwd) return null;
  return resolveSessionId(path.resolve(cwd, raw));
}

/** workflow 容器 run（批处理壳）判据：`status.mode === "workflow"`。 */
export function isWorkflowContainer(status) {
  return status?.mode === "workflow";
}

/**
 * 容器引用的真实子 runId（去重、只留 UUID 形状、排除容器自身）。
 * 两处来源互补：`workflowChildren.children[].runId` 与 `steps[].runId`。
 * @param {any} status
 * @param {string} containerRunId
 * @returns {string[]}
 */
export function workflowChildRunIds(status, containerRunId) {
  const ids = new Set();
  const collect = (value) => {
    if (typeof value !== "string") return;
    const id = value.toLowerCase();
    if (id === containerRunId || !UUID_NAME.test(id)) return;
    ids.add(id);
  };
  const children = status?.workflowChildren?.children;
  if (Array.isArray(children)) for (const child of children) collect(child?.runId);
  const steps = Array.isArray(status?.steps) ? status.steps : [];
  for (const step of steps) collect(step?.runId);
  return [...ids];
}

/**
 * `steps[].sessionFile` 原始候选（按 step 顺序，只返回非空字符串原值）。
 * 仅提取原值；在线读取的基准目录见 stepSessionFileBase，越界拒绝、头行校验仍归核心。
 * @param {any} status
 * @returns {string[]}
 */
export function stepSessionFileCandidates(status) {
  const steps = Array.isArray(status?.steps) ? status.steps : [];
  const out = [];
  for (const step of steps) {
    const raw = step?.sessionFile;
    if (typeof raw === "string" && raw) out.push(raw);
  }
  return out;
}

/** 在线读取的相对 sessionFile 只认绝对 cwd，否则以状态文件所在目录为基准（不是授权根）。 */
export function stepSessionFileBase(status, statusFile) {
  const cwd = status?.cwd;
  return typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : path.dirname(statusFile);
}

/** 单行文本：压空白、截 200 字符。 */
export function oneLine(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** 第一个对象 step（真机 `steps[0]` 是最外层执行体）。 */
export function firstStep(status) {
  const steps = Array.isArray(status?.steps) ? status.steps : [];
  return steps.find((step) => step && typeof step === "object") ?? null;
}

/** 失败原因：run 级字段优先，其次 step 级；只在失败态返回。 */
export function failureReasonOf(status, state) {
  if (!FAILURE_STATES.has(String(state).toLowerCase())) return null;
  const step = firstStep(status);
  const candidates = [
    status?.failureReason,
    status?.failure?.reason,
    status?.failure?.message,
    status?.error?.message,
    typeof status?.error === "string" ? status.error : null,
    step?.failureReason,
    step?.error?.message,
    typeof step?.error === "string" ? step.error : null,
  ];
  for (const candidate of candidates) {
    const text = oneLine(candidate);
    if (text) return text;
  }
  return null;
}

function numberOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/** 时间戳字段：真源是 ms 数字（`startedAt`/`lastUpdate`）；也容忍 ISO 字符串，读不出来 → null。 */
export function msOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 面板字段解码：步骤数计整个数组，标签/代理取第一个对象 step；计数缺失保留 null。
 * 只提供解码后的读数；state 由核心传入，时长、时间展示格式与响应字段仍由核心决定。
 */
export function agentPanelFields(status, state) {
  const step = firstStep(status);
  return {
    stepCount: Array.isArray(status?.steps) ? status.steps.length : 0,
    label: oneLine(step?.label ?? status?.label ?? status?.title ?? null),
    agent: oneLine(step?.agent ?? status?.agent ?? null),
    toolCount: numberOrNull(status?.toolCount ?? step?.toolCount),
    turnCount: numberOrNull(status?.turnCount),
    startedAtMs: msOrNull(status?.startedAt),
    lastActivityAtMs: msOrNull(status?.lastUpdate) ?? msOrNull(status?.lastActivityAt),
    failureReason: failureReasonOf(status, state),
  };
}

/** 重启后复核单条：`verdict` 闭合四值 `still_alive|terminal|interrupted|unknown`。 */
export function recheckVerdict(status, boot) {
  if (!status) return { state: "unknown", verdict: "unknown" };
  const raw = typeof status.state === "string" && status.state ? status.state : null;
  if (!raw) return { state: "unknown", verdict: "unknown" };
  const lower = raw.toLowerCase();
  if (!isVersioned(status)) {
    if (!KNOWN_STATES.has(lower)) return { state: "unknown", verdict: "unknown" };
    if (TERMINAL_STATES.has(lower)) return { state: raw, verdict: "terminal" };
    return { state: raw, verdict: "unknown" };
  }
  if (!KNOWN_STATES.has(lower) && !TERMINAL_STATES.has(lower)) return { state: "unknown", verdict: "unknown" };
  if (TERMINAL_STATES.has(lower)) return { state: raw, verdict: "terminal" };
  if (pidAlive(status.pid, boot) === true && bootMatches(status, boot)) {
    return { state: raw, verdict: "still_alive" };
  }
  return { state: raw, verdict: "interrupted" };
}
