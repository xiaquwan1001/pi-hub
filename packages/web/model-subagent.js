// 子代理 steer / 切换计划的跨端纯函数模块（client-audit P1-2/P1-3）：与安卓
// `SubagentRuns.kt#subagentSteerPlan`/`subagentSteerReply`/`subagentChildSwitchPlan`/`nextSubagentToken` 同口径。
// 为什么单列：这些是纯函数（不碰 DOM / 不发请求），`subagent.js` 是渲染层（A14 禁渲染层定义 B 表声明名）；
// `subagent.js` 只 import + re-export，UI 行为经 `test/web-subagent.mjs` 直接消费。

import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import { subagentRow, subagentRunHeader, subagentStatusView } from "./model.js";

/** 服务端能力位名：`GET /v1/subagents` 响应的 `caps[]` 含这位才说明 `POST /v1/subagents/:runId/steer` 已接线。 */
export const SUBAGENT_STEER_CAPABILITY = "subagent-steer";
/** 入口不可用时的 i18n 键（能力位未置位 / 旧服务端缺 `caps`；与 index.html 的静态默认一致）。 */
const STEER_DISABLED_KEY = "subagent.steer.disabled";
/** 可用时输入框的占位键（dispatch-r6 PLAN §2.3 冻结文案）。 */
const STEER_PLACEHOLDER_KEY = "subagent.steer.placeholder";

/** 能力位里有没有 `subagent-steer`：缺字段/坏值/对象冒充一律当「没有」（旧服务端形状）。 */
function hasSteerCapability(caps) {
  return Array.isArray(caps) && caps.some((cap) => cap === SUBAGENT_STEER_CAPABILITY);
}

/**
 * steer 计划（dispatch-r4 §3 的客户端缝 + dispatch-r6 W2 真发送；client-audit P1-2 canonical）：
 * 优先用选中行的 `actions`；旧服务端回退能力位 + steerable，再统一检查 runId、session 和 text。
 * body 就是 PLAN §2.1 的线格式 `{session, text}`（`session` = 子代理的父会话 id）。
 * 本函数只算计划，不发请求——`sendSteer` 照单只发一次。
 * @param {{capabilities?: unknown, runId?: unknown, session?: unknown, text?: unknown, steerable?: unknown, actions?: unknown, actionsReason?: unknown}} [input]
 * @returns {{ok:true, method:string, path:string, body:{session:string, text:string}}|{ok:false, reason:string}}
 */
export function steerPlan(input) {
  // 坏入参（null/字符串/…）当「什么都没声明」：能力位缺失 ⇒ server_no_steer，不抛
  const { capabilities, runId, session, text, steerable, actions, actionsReason } = input && typeof input === "object" ? input : {};
  // additive 过渡形状（D27 第 4 条）：新服务端在 agents[] 行里直接给 actions（+actionsReason），
  // 有 actions 就只信服务端算出的动作（含终态不亮按钮）；缺字段的老服务端回退旧判据 caps+steerable。
  if (Array.isArray(actions)) {
    if (!actions.some((action) => action === "steer")) {
      return { ok: false, reason: typeof actionsReason === "string" && actionsReason ? actionsReason : "server_no_steer" };
    }
  } else {
    if (!hasSteerCapability(capabilities)) return { ok: false, reason: "server_no_steer" };
    // 归属可操作门：服务端显式标 `steerable:false`（祖先/交接前旧会话的 run）就不发请求；
    // 旧服务端缺这个字段（undefined）⇒ 保持旧行为，不靠客户端猜归属。
    if (steerable === false) return { ok: false, reason: "not_steerable" };
  }
  const id = typeof runId === "string" ? runId.trim() : "";
  if (!id) return { ok: false, reason: "unknown_run" };
  const parent = typeof session === "string" ? session.trim() : "";
  if (!parent) return { ok: false, reason: "invalid_session" };
  const body = typeof text === "string" ? text.trim() : "";
  if (!body) return { ok: false, reason: "empty_text" };
  return {
    ok: true,
    method: "POST",
    path: endpointPath("subagent-steer", { runId: id }),
    body: { session: parent, text: body },
  };
}

/**
 * steer 入口与发送计划同口径：先读 `actions`，旧服务端回退 `caps` + `steerable`。
 * `canSend` 另要求「有选中的 run」+「文本非空白」：发送按钮按下之前就得挡住空文本（服务端会 400）。
 * @param {{caps?: unknown, runId?: unknown, text?: unknown, steerable?: unknown, actions?: unknown, actionsReason?: unknown}} [input]
 * `showReadOnlyNote` 只提示缺少引导通道；已结束或不属于本会话的 run 另给行内原因。
 * @returns {{enabled:boolean, canSend:boolean, showReadOnlyNote:boolean, placeholder:string, sendLabel:string, disabledText:string}}
 */
export function steerUiState(input) {
  const { caps, runId, text, steerable, actions, actionsReason } = input && typeof input === "object" ? input : {};
  const actionList = Array.isArray(actions) ? actions : null;
  const capability = hasSteerCapability(caps);
  // 服务端显式 `steerable:false`（祖先/交接前旧会话的 run）⇒ 不可操作；缺字段（旧服务端）= undefined 保持旧行为。
  const owned = steerable !== false;
  // 有 actions（新服务端）就用服务端动作，不自己拼 alive/state/steerable/caps；缺字段回退旧判据。
  const enabled = actionList ? actionList.some((action) => action === "steer") : capability && owned;
  const run = typeof runId === "string" && runId.trim() !== "";
  const typed = typeof text === "string" && text.trim() !== "";
  const actionDisabledKey =
    actionsReason === "not_steerable"
      ? "subagent.steer.notSteerable"
      : actionsReason === "not_alive"
        ? "subagent.steer.notAlive"
        : STEER_DISABLED_KEY;
  const disabledKey = actionList
    ? actionDisabledKey
    : capability && !owned
      ? "subagent.steer.notSteerable"
      : STEER_DISABLED_KEY;
  const showReadOnlyNote = actionList ? actionsReason === "server_no_steer" : !capability;
  return {
    enabled,
    canSend: enabled && run && typed,
    showReadOnlyNote,
    placeholder: t(enabled ? STEER_PLACEHOLDER_KEY : disabledKey),
    sendLabel: t(enabled ? "subagent.steer.send" : "subagent.steer.button"),
    disabledText: t(disabledKey),
  };
}

/**
 * HTTP 状态 + 错误码 → 行内文案的**键表**（PLAN §2.3 的五条，一条不多）：键是 `<status> <code>`，
 * `clear`/`disable` 也由这条键决定，别在下面再写第二套判断。表外的一律走「带状态码的通用失败」。
 * 存键不存字：文案在取用时才过 `t()`（模块求值期不能就把文案定死，否则语言切换不了）。
 */
const STEER_RESULT_KEY_TABLE = {
  202: "subagent.steer.sent",
  "409 not_alive": "subagent.steer.notAlive",
  "409 not_steerable": "subagent.steer.notSteerable",
  "409 server_no_steer": STEER_DISABLED_KEY,
  "400 invalid_text": "subagent.steer.invalidText",
  "404 unknown_run": "subagent.steer.unknownRun",
};

/**
 * 发送结果的呈现口径（纯函数；client-audit P1-2 canonical）：**只有 202 算 ok** 并清空输入框；
 * `409 server_no_steer` ⇒ 退回 disabled；其余五码给各自的定文案；表外（含 `409 steer_rejected`、
 * 网络失败）给带状态码的通用失败。返回的 `key` 与安卓 `SubagentRuns.kt#subagentSteerReply` 同一张表。
 * @param {unknown} status HTTP 状态码（网络失败传 0）
 * @param {unknown} body 服务端响应体（错误形状 `{error:{code}}`）
 * @returns {{ok:boolean, clear:boolean, disable:boolean, code:string, key:string, text:string}}
 */
export function steerResultText(status, body) {
  // 取服务端错误码：只认字符串（坏入参/缺字段当空串）。这里刻意先取到 `raw` 再判类型：
  // 直接写「字段点 code 与字面量比较」的形状（注释里也算），会被 `scripts/check-protocol.mjs`
  // 当成「消费了一个错误码」——`string` 就成了未声明的错误码分支。
  const raw = body?.error?.code;
  const code = typeof raw === "string" ? raw : "";
  const key = code ? `${status} ${code}` : String(status);
  const hitKey = STEER_RESULT_KEY_TABLE[key];
  if (!hitKey) {
    // 表外码的通用文案：带状态码，且有条件码就一并带上；网络失败（status 0/falsy）走 network 键。
    // 键名（key）与安卓 `SubagentRuns.kt#subagentSteerReply` 同一张表：跨端夹具只比 key 不比本地化字。
    const fallbackKey = status
      ? (code ? "subagent.steer.httpErrorCode" : "subagent.steer.httpError")
      : "subagent.steer.network";
    return {
      ok: false,
      clear: false,
      disable: false,
      code,
      key: fallbackKey,
      text: status
        ? t(code ? "subagent.steer.httpErrorCode" : "subagent.steer.httpError", { status, code })
        : t("subagent.steer.network"),
    };
  }
  return {
    ok: key === "202",
    clear: key === "202",
    disable: key === "409 server_no_steer",
    code,
    key: hitKey,
    text: t(hitKey),
  };
}

/**
 * 列表栏的行模型（纯函数）：本会话 `agents[]` → 「能不能点 / 点了切哪一行」。
 * 行文案与面板行、页头同源（`subagentRow` / `subagentRunHeader`）：`label` + `状态 · agent · N 轮`。
 * `childSessionId` 只认非空字符串（服务端解析不到子会话文件就是 `null`）⇒ 该行置灰不可点。
 * @param {unknown} agents 服务端 `GET /v1/subagents?agents=1` 的 `agents[]`
 */
export function subagentSwitchRows(agents) {
  const list = Array.isArray(agents) ? agents : [];
  return list.map((agent) => {
    const header = subagentRunHeader(agent);
    const row = subagentRow(agent ?? {});
    const status = subagentStatusView(agent);
    return {
      runId: row.runId,
      label: header.title,
      state: header.state,
      statusText: status.text,
      statusClass: status.className,
      agent: header.agent,
      detail: [header.agent, row.turnsText].filter(Boolean).join(" · "),
      alive: header.alive,
      childSessionId: header.childSessionId,
      openable: Boolean(header.childSessionId),
    };
  });
}

/**
 * 世代号递增（纯函数，与安卓 `SubagentRuns.kt#nextSubagentToken` 同口径）：负数/坏值回到 1，
 * 绝不复用旧世代（晚到的旧响应按 `token.gen !== generation` 丢弃）。
 * @param {number} previousToken
 * @returns {number}
 */
export function nextSubagentToken(previousToken) {
  const next = Number(previousToken) + 1;
  return next <= 0 ? 1 : next;
}

/**
 * 切换计划（纯函数；client-audit P1-3 canonical）：点列表另一行时该做什么。返回的四个开关就是实现要执行的动作
 * （清轮询 / 世代号 +1 / 正文回顶 / 父会话不动），`switchChildSession` 照单执行，不另算一套。
 * 拒绝原因（判定顺序与安卓 `SubagentRuns.kt#subagentChildSwitchPlan` 一致）：
 * `unknown_run`（runId 空白或不在本会话清单里）→ `no_subagents`（清单为空）→ `already_open`（点的就是当前行）
 * → `no_child_session`（该行没有子会话文件）。
 * @param {{agents?: unknown, currentRunId?: string, runId?: string}} [input]
 * @returns {{ok:true, childRunId:string, childSessionId:string, cancelPoll:boolean,
 *            bumpGeneration:boolean, scrollTop:number, keepParentSession:boolean}|{ok:false, reason:string}}
 */
export function subagentSwitchPlan({ agents, currentRunId, runId } = {}) {
  if (!runId) return { ok: false, reason: "unknown_run" };
  const rows = subagentSwitchRows(agents);
  if (!rows.length) return { ok: false, reason: "no_subagents" };
  const target = rows.find((row) => row.runId && row.runId === runId);
  if (!target) return { ok: false, reason: "unknown_run" };
  if (target.runId === currentRunId) return { ok: false, reason: "already_open" };
  if (!target.openable) return { ok: false, reason: "no_child_session" };
  return {
    ok: true,
    childRunId: target.runId,
    childSessionId: target.childSessionId,
    cancelPoll: true,
    bumpGeneration: true,
    scrollTop: 0,
    keepParentSession: true,
  };
}
