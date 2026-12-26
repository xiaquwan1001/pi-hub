/**
 * hub 侧交接服务（**已冻结**：maintenance-slim-r2 T4）。
 *
 * 归属：handoff 属 peer-session 插件能力（`pi-agent-handoff` / `pi-peer-agent`）；
 * `POST /v1/handoff` / `GET /v1/handoff` 仍留在 `protocolVersion=1` 契约（删除属破坏性变更），
 * 本轮冻结、不再扩展；迁移需同步协议 legacy 标记与 web/android 消费端（见 T4 报告）。
 * 会话血缘只读展示仍派生自 pi 会话头 `parentSession` + hub 交接记录（handoffs.json，待收薄）。
 */
// hub 侧交接服务（hub-handoff-r1）：一次调用完成「建新会话 → 投 kickoff →（可选）停旧会话」。
//
// 为什么要有它：hub 固定 `--mode rpc`，会话内没有 TUI，`pi-agent-handoff` 的 `/handoff-new`
// 在 rpc 下一律 `not-tui` 拒收（2026-12-10 PiliPlus-apk 会话的 auto_switch handoff 就这样静默失败）。
// 接口形状与 code 全集见 `docs/archive/hub-handoff-r1/PLAN.md` §1（**定稿，不得改名/改语义**）。
//
// 本模块只做纯逻辑：会话子进程的边界操作（取索引、open、prompt、abort）全部走 `deps`，
// 所以既能被 `src/server.mjs` 接线，也能被 `test/handoff.mjs` 用假 deps 单测（不 spawn pi）。
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HttpError } from "./registry.mjs";
import { DEFAULT_RETRY_AFTER_MS, errorEnvelopeExtra } from "./error-envelope.mjs";

/** 简报最短字符数（`trim()` 之后计）：太短的 brief 交接过去等于没交接。 */
export const HANDOFF_MIN_CHARS = 40;
/** 简报最大字节数（UTF-8）：kickoff 是一次 prompt，别把整个上下文塞进去。 */
export const HANDOFF_MAX_BYTES = 32768;
/** 幂等窗口：同一 `(from, briefHash, relation, stopOld)` 在 10 min 内重复提交只算一次交接。 */
export const HANDOFF_DEDUPE_TTL_MS = 10 * 60 * 1000;
/** `relation` 词表（DECISIONS Q2）：仅 `handoff` 写 `handedOffTo` 并强制旧会话 inactive。 */
export const HANDOFF_RELATIONS = ["handoff", "spawn", "relay", "fork"];
/** 缺省兼容推断：显式合法 relation 原样收；缺省/未知按 kind/stopOld 推断（relay kind→relay；显式 stopOld:false→spawn；其余含未传→handoff 兼容旧 API）。 */
export function resolveHandoffRelation(value, stopOld, kind) {
  if (HANDOFF_RELATIONS.includes(value)) return value;
  if (kind === "relay") return "relay";
  return stopOld === false ? "spawn" : "handoff";
}
/** 429/5xx 的可重试建议等待（ms）；Q8 词表冻结值，现由通用 `error-envelope.mjs` 统一提供。 */
export const HANDOFF_RETRY_AFTER_MS = DEFAULT_RETRY_AFTER_MS;
/** Q8 错误体 additive 字段：委托通用 `errorEnvelopeExtra`（429/5xx 可重试带 `retryAfterMs`；其余 4xx `retryable:false`）。 */
export function handoffErrorExtra(status, { retryAfterMs } = {}) {
  return errorEnvelopeExtra(status, { retryAfterMs });
}

/** kickoff 投递与 `POST /v1/sessions/:id/prompt` 同一条 timeout 口径（扩展对话框可能 await）。 */
const KICKOFF_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 能力查询（`GET /v1/handoff`）：`available` 恒 true 是**服务端事实**——
 * hub 起了这个路由就有这个能力；插件那边用 `PI_HUB=1` + 这个 200 判定是否把 capability 翻转。
 */
export function handoffCapability() {
  return {
    available: true,
    provider: "hub",
    // serve 恒 spawn `pi --mode rpc`（attach 的会话也一样是 rpc 语义），所以这个字段是常量。
    mode: "rpc",
    minBriefChars: HANDOFF_MIN_CHARS,
    maxBriefBytes: HANDOFF_MAX_BYTES,
  };
}

/**
 * kickoff 文本（PLAN §1.2 的形状 + r6-compat §6.5 的冻结前缀）：
 *
 * ```
 * 【pi:handoff:kickoff】# <goal 或 "（未指定目标）">   ← 插件侧语法冻结：客户端一条正则即可分类
 * [交接] 来自会话 <fromId 或 "unattached">（cwd: <cwd>）
 * 目标：<goal>            ← 只在给了 goal 时出现
 *
 * <brief 正文>            ← 原样，一个字不改
 * ```
 * `#` 后留一个空格（`【pi:<source>[:<kind>]】 # <goal>`），与 kit 的 `NOTIFY_TAG_RE` 同构。
 * @param {{from?: string|null, cwd: string, goal?: string|null, brief: string}} input
 */
export function kickoffText({ from = null, cwd, goal = null, brief }) {
  const tag = `【pi:handoff:kickoff】 # ${goal ?? "（未指定目标）"}`;
  const head = `[交接] 来自会话 ${from ?? "unattached"}（cwd: ${cwd}）`;
  const lines = [tag, head];
  if (goal) lines.push(`目标：${goal}`);
  return `${lines.join("\n")}\n\n${brief}`;
}

/** 进程内幂等表：key = `(from, briefHash, relation, stopOld)`（DECISIONS-R2 Q8a）。只放内存（重启即失效，够用；不写盘）。 */
const dedupe = new Map();

/** 清空幂等表（测试用：同一进程里多组用例不互相命中）。 */
export function resetHandoffDedupe() {
  dedupe.clear();
}

/** `snapshot()` 里算「旧会话正在跑」的字段：status 或流式/压缩位（PLAN §1 第 4 条）。 */
const BUSY_STATUSES = new Set(["running", "thinking", "compacting"]);

function isBusy(snapshot) {
  if (!snapshot) return false;
  if (snapshot.isStreaming === true || snapshot.isCompacting === true) return true;
  return BUSY_STATUSES.has(snapshot.status);
}

function briefHash(brief) {
  return createHash("sha256").update(brief, "utf8").digest("hex");
}

/**
 * 旧会话停机（dispatch-r12 §1.2c）：先 `abort` 礼貌收尾（失败不暴露、不阻塞停机），
 * 再真正 `stop("stopped")` 让子进程退出、registry 把它移出 live（只 abort 会留着 live 槽位与旧行待唤醒）。
 * 失败细节不暴露（它不该让整个交接失败），结论只体现在 `stoppedOld`。
 */
async function stopOldSession(live) {
  let aborted = false;
  try {
    await live.command("abort", {});
    aborted = true;
  } catch {
    aborted = false;
  }
  if (typeof live.stop === "function") {
    try {
      live.stop("stopped");
      return true;
    } catch {
      return aborted;
    }
  }
  return aborted;
}

/**
 * 一次交接。成功返回响应体（调用方按 `dedupe` 决定 201 / 200）；失败一律抛 `HttpError`。
 *
 * @param {{
 *   resolveSession: (id: string) => ({live?: object|null, cwd?: string|null}|null),
 *   openSession: (input: {id: string, cwd: string}) => Promise<object>,
 *   liveSession?: (id: string) => object|null,
 *   cwdExists?: (p: string) => boolean,
 *   now?: () => number,
 *   log?: (...args: any[]) => void,
 * }} deps 会话子进程边界（server 用 registry / findSession 实现，测试用假实现）
 * @param {{from?: string, cwd?: string, brief?: string, goal?: string, kind?: string, stopOld?: boolean, relation?: string}} [input]
 */
export function submitHandoff(deps, input = {}) {
  // 同步返回 Promise（实现体在 runHandoff）：调用方一律 `await`，路由层不必区分两种形状。
  return runHandoff(deps, input);
}

async function runHandoff(deps, input) {
  const fromId = typeof input.from === "string" && input.from.trim() ? input.from.trim() : null;
  const brief = typeof input.brief === "string" ? input.brief : "";
  const goal = typeof input.goal === "string" && input.goal.trim() ? input.goal.trim() : null;
  // kind 词表按调用方原样收（`tool` 工具触发、`relay` 双机夜间接力都不能被压成 renew）；
  // 未知/缺省才回落 `renew`。
  const kind = input.kind === "auto" || input.kind === "tool" || input.kind === "relay" ? input.kind : "renew";
  const stopOld = input.stopOld === true;
  // relation 缺省兼容推断（Q2）：stopOld:true → handoff（交棒），stopOld:false → spawn（平级派生）。
  const relation = resolveHandoffRelation(input.relation, input.stopOld, kind);

  // 先校验 brief（与 cwd/from 无关的前置条件），保证「格式坏」永远先报 400。
  if (brief.trim().length < HANDOFF_MIN_CHARS) {
    throw new HttpError(400, `brief must be at least ${HANDOFF_MIN_CHARS} characters`, "brief_too_short");
  }
  const bytes = Buffer.byteLength(brief, "utf8");
  if (bytes > HANDOFF_MAX_BYTES) {
    throw new HttpError(400, `brief must be at most ${HANDOFF_MAX_BYTES} bytes (got ${bytes})`, "brief_too_large");
  }

  let from = null;
  if (fromId) {
    from = deps.resolveSession(fromId) ?? null;
    if (!from) throw new HttpError(404, `unknown session ${fromId}`, "from_not_found");
  }

  // cwd 来源：body.cwd 优先，否则从 `from` 的会话索引取（与 server 的 findSession 同口径）。
  const rawCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd : (from?.cwd ?? null);
  if (!rawCwd) {
    throw new HttpError(400, "cwd is required when from is not given (or that session has no cwd)", "cwd_missing");
  }
  const cwd = path.resolve(rawCwd);
  const cwdExists = deps.cwdExists ?? ((p) => fs.existsSync(p));
  if (!cwdExists(cwd)) throw new HttpError(400, `cwd does not exist: ${cwd}`, "cwd_missing");

  const now = (deps.now ?? Date.now)();
  const digest = briefHash(brief);
  // 幂等键含 relation+stopOld（Q8a）：跨 relation 同 from+brief 是新请求，不是重放；响应仍回 digest 原文。
  const key = `${fromId ?? "unattached"}:${digest}:${relation}:${stopOld ? 1 : 0}`;
  for (const [k, v] of dedupe) if (now - v.at >= HANDOFF_DEDUPE_TTL_MS) dedupe.delete(k);
  const hit = dedupe.get(key);
  if (hit) {
    // 命中幂等：不建第二个会话，也不重复 abort；回同一个 id。（200 + dedupe:true）
    deps.log?.("handoff dedupe", fromId ?? "unattached", hit.id);
    return {
      ok: true,
      dedupe: true,
      id: hit.id,
      // 血缘：重放也要回同一个 parentId（插件据此把「谁交棒」写进审计）。
      parentId: fromId,
      cwd: hit.cwd,
      kickoff: "posted",
      // dedupe 用的就是 `sha256(brief)` 的十六进制：插件把它写进 audit.log，重放时能对上账。
      briefHash: digest,
      stoppedOld: hit.stoppedOld,
      kind: hit.kind,
      relation: hit.relation,
      session: deps.liveSession?.(hit.id)?.snapshot() ?? null,
    };
  }

  const oldLive = from?.live ?? null;
  if (oldLive && !stopOld && isBusy(oldLive.snapshot())) {
    throw new HttpError(
      409,
      `old session ${fromId} is busy; pass stopOld:true to abort it first`,
      "old_busy",
    );
  }

  const id = randomUUID();
  if (id === fromId) {
    // 生成 id 就是新会话，正常永不等于 from；保留这个 code 是为了「from 就是新建的那个」这类错用。
    throw new HttpError(409, `cannot hand off session ${fromId} to itself`, "same_session");
  }

  // 新会话不继承旧会话的 name/model：交接简报就是它的第一句话（PLAN §1.1 没有 name 字段）。
  const session = await deps.openSession({ id, cwd });
  const kickoff = kickoffText({ from: fromId, cwd, goal, brief });
  // 与 `POST /v1/sessions/:id/prompt` 同一条路径（同一个 `session.command("prompt", {message})`）。
  try {
    await session.command("prompt", { message: kickoff }, { timeoutMs: KICKOFF_TIMEOUT_MS });
  } catch (err) {
    // pi 的原始 reason 原样进 message：调用方要能判断「为什么没接上」，不能只看一个 code。
    throw new HttpError(409, err?.message ?? "prompt rejected", "prompt_rejected");
  }
  session.noteUserText?.(kickoff);

  // 停旧会话放在 kickoff 投递之后：新会话没接上就不该动旧会话。
  const stoppedOld = stopOld && oldLive ? await stopOldSession(oldLive) : false;

  dedupe.set(key, { id, cwd, stoppedOld, kind, relation, at: now });
  // 血缘回调（可选）：server 用它把 `old -> new` 落到 handoffs.json，供会话行 `parentId`/`handedOffTo`/`lineage` 读。
  // `kind`/`goal`/`relation` 随边一起持久化（客户端要显示「工具触发/renew」与交接目标；只有 relation=handoff 算交棒）。
  if (fromId) deps.linkHandoff?.(fromId, id, { kind, goal, relation });
  deps.log?.("handoff", fromId ?? "unattached", "->", id, `cwd=${cwd}`, `relation=${relation}`, `stopOld=${stopOld} stoppedOld=${stoppedOld}`);

  return {
    ok: true,
    dedupe: false,
    id,
    // 血缘：`parentId` = 被交接的旧会话（`stopOld:false` 时同样回，插件靠它串起来）。
    parentId: fromId,
    cwd,
    kickoff: "posted",
    briefHash: digest,
    stoppedOld,
    kind,
    relation,
    session: session.snapshot(),
  };
}
