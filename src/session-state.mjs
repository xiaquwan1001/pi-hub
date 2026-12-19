/**
 * 会话状态唯一投影（session-ops-panel-r1 Phase 1，DESIGN §2.2）。
 *
 * 为什么单独成模块：`liveness` / `parked` / `inactive` / `live` 以前在 `/v1/sessions`、
 * `/v1/sessions?live=1`、`session_live` 帧、`/v1/health`、`/v1/admin/status.liveSessions`
 * 五处各自计算/转发（DESIGN §1.7 #5）。这里把它们收成一个纯函数：
 *   输入全部来自真源（registry.live / 外部 owner 指针 / pi-auto / inactive 偏好 / 交接血缘），
 *   输出 `SessionView` + legacy alias `liveness`；不读盘、不缓存、不落盘。
 *
 * 权威字段（DESIGN §2.2 / P2-3）：`presence/work/owner/revivable/revivableReason/inactive/parked`；
 * `liveness` 是 legacy alias（由 SessionView 导出，不是第二套计算），且仅由行构造器在
 * presence ∈ {live,attached} 时导出（F6）。协议 v2 删除计划见 DESIGN §2.2。
 */
import { LIVENESS } from "./auto-status.mjs";

/** `presence` 词表（§2.2 联合规则表）：与 `owner` 一一对齐。 */
export const PRESENCE = Object.freeze({
  live: "live",
  attached: "attached",
  external: "external",
  closed: "closed",
});

/** `work` 词表：仅 live/attached 有意义（external/closed ⇒ null）。 */
export const WORK = Object.freeze({ working: "working", idle: "idle" });

/** `presence` → `owner`（联合规则表）。 */
export const OWNER_OF_PRESENCE = Object.freeze({
  [PRESENCE.live]: "hub",
  [PRESENCE.attached]: "attached",
  [PRESENCE.external]: "external",
  [PRESENCE.closed]: "none",
});

/**
 * 「已关闭会话能不能重建」的跳过原因（唯一口径，与 `admin.mjs#resumeEligibility` 同序同词）：
 * null = 可重建；否则 `invalid_snapshot | no_cwd | no_session_file | empty | inactive`。
 * @param {{id?:string|null, cwd?:string|null, sessionFile?:string|null, meaningful?:boolean, empty?:boolean, inactive?:boolean}} input
 */
export function closedRevivableReasonOf({ id = null, cwd = null, sessionFile = null, meaningful = null, empty = false, inactive = false } = {}) {
  if (!id) return "invalid_snapshot";
  if (!cwd) return "no_cwd";
  if (!sessionFile) return "no_session_file";
  const isMeaningful = meaningful === null || meaningful === undefined ? !(empty === true) : meaningful === true;
  if (!isMeaningful) return "empty";
  if (inactive === true) return "inactive";
  return null;
}

/**
 * 唯一投影（纯函数）：`presence × work × owner + inactive 偏好 + revivable`。
 *
 * @param {object} input 全部可选（缺省 = closed/空会话）：
 *   - id: string|null
 *   - live: boolean          hub 是否持有该会话对象（LiveSession 或 AttachedSession）
 *   - attached: boolean      hub 持有的是 AttachedSession（只读跟随）而非 hub 自有 LiveSession
 *   - externalOwnerAlive: boolean  外部 owner 指针存活（仅非 live 行由调用方现算）
 *   - working: boolean       「正在干活」（workingStateOf 的结论；仅 live/attached 有意义）
 *   - parked: boolean        pi-auto 豁免（仅 live/attached && !working 生效）
 *   - inactive: boolean      持久化用户偏好（sessions-inactive / preferences）
 *   - handedOffTo: string|null  交棒血缘（handoffs.json）
 *   - cwd / sessionFile: string|null；meaningful/empty: 是否非空会话
 * @returns {{id, presence, work, owner, externalOwnerAlive, parked, inactive, handedOffTo, revivable, revivableReason, liveness}}
 *   `liveness` = legacy alias，与旧 `livenessFor` 逐例等价：
 *   active 优先 → handedOffTo 例外（强制 inactive）→ live/attached 非 active 按 parked/inactive。
 */
export function deriveSessionState({
  id = null,
  live = false,
  attached = false,
  externalOwnerAlive = false,
  working = false,
  parked = false,
  inactive = false,
  handedOffTo = null,
  cwd = null,
  sessionFile = null,
  meaningful = false,
  empty = false,
} = {}) {
  const presence = live
    ? attached
      ? PRESENCE.attached
      : PRESENCE.live
    : externalOwnerAlive === true
      ? PRESENCE.external
      : PRESENCE.closed;
  const owner = OWNER_OF_PRESENCE[presence];
  const isLive = presence === PRESENCE.live || presence === PRESENCE.attached;
  const work = isLive ? (working === true ? WORK.working : WORK.idle) : null;
  const handoff = typeof handedOffTo === "string" && handedOffTo ? handedOffTo : null;
  const rawParked = isLive && working !== true && parked === true;

  let revivable = false;
  let revivableReason = null;
  if (presence === PRESENCE.external) {
    // 外部 owner 活着时 registry.open 不会以「可重建」语义接手（DESIGN §2.2 external 行）：保守 false。
    revivableReason = "external_owner";
  } else if (presence === PRESENCE.closed) {
    revivableReason = closedRevivableReasonOf({ id, cwd, sessionFile, meaningful, empty, inactive });
    revivable = revivableReason === null;
  }

  // legacy alias：由 SessionView 导出，不独立计算（P1-3）。
  // handedOffTo 例外是唯一一处：非 active 且已交棒 ⇒ 强制 inactive（不得显示待唤醒），parked 随之为 false。
  let liveness;
  if (isLive && work === WORK.working) liveness = LIVENESS.active;
  else if (handoff !== null || presence === PRESENCE.closed) liveness = LIVENESS.inactive;
  else if (isLive) liveness = rawParked ? LIVENESS.parked : LIVENESS.inactive;
  else liveness = LIVENESS.inactive;
  const isParked = liveness === LIVENESS.parked;

  return {
    id: id ?? null,
    presence,
    work,
    owner,
    externalOwnerAlive: externalOwnerAlive === true,
    parked: isParked,
    inactive: inactive === true,
    handedOffTo: handoff,
    revivable,
    revivableReason,
    liveness,
  };
}

/**
 * 行构造器共用的 additive 字段（`liveSessions[]` / `/v1/admin/status` 契约）：
 * 从投影结果里挑出对外字段（权威 SessionView 子集 + legacy `liveness`）。
 * 注意：`liveness` 只在 presence ∈ {live,attached} 的行导出（F6）；调用方传 `includeLiveness`。
 */
export function sessionStateFields(state, { includeLiveness = false } = {}) {
  const out = {
    presence: state.presence,
    work: state.work,
    owner: state.owner,
    externalOwnerAlive: state.externalOwnerAlive,
    parked: state.parked,
    inactive: state.inactive,
    handedOffTo: state.handedOffTo,
    revivable: state.revivable,
    revivableReason: state.revivableReason,
  };
  if (includeLiveness) out.liveness = state.liveness;
  return out;
}

/**
 * 把 SessionView 行聚合成 `counts:{live,working,parked,inactive,revivable}`（DESIGN §2.3 ServiceView）。
 * 纯函数：不读盘、不缓存；调用方决定聚合范围（当前 `/v1/admin/status` 聚合 live 会话投影）。
 */
export function aggregateSessionCounts(rows = []) {
  const counts = { live: 0, working: 0, parked: 0, inactive: 0, revivable: 0 };
  for (const row of rows ?? []) {
    if (!row || typeof row !== "object") continue;
    const presence = row.presence ?? (row.live === true ? PRESENCE.live : null);
    if (presence === PRESENCE.live || presence === PRESENCE.attached) counts.live += 1;
    if (row.work === WORK.working) counts.working += 1;
    if (row.parked === true) counts.parked += 1;
    if (row.inactive === true) counts.inactive += 1;
    if (row.revivable === true) counts.revivable += 1;
  }
  return counts;
}
