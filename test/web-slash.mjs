#!/usr/bin/env node
// native-slash-r1 网页侧契约：`web/model.js` 的解析 / 路由决策 / 候选过滤。
//
// 纯函数单测（不碰 DOM）：app.js 的 `send()`、`updateSlash()`、`toast()` 都直接调用这些函数，
// 所以这里覆盖的就是真实分流逻辑。每条断言配坏样本自证（坏样本必须判红）。
import {
  applyUiNotify,
  nativeHelpText,
  nativeModelListText,
  nativeSlashRoute,
  parseNativeSlash,
  planSlashSend,
  slashArgumentCandidates,
  slashCandidates,
  slashCompletionAt,
  slashSourceLabel,
  uiNotifyToastText,
} from "../packages/web/model.js";
import { readFileSync } from "node:fs";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const goodOk = assertion(good) === true;
  const badRed = assertion(bad) === false;
  check(`${name}（坏样本自证：${badRed ? "红" : "恒真 ✗"}）`, goodOk && badRed, detail);
};

/** `GET /v1/commands` 合并表的样子（builtin 在前 + 两条扩展项）。 */
const COMMANDS = [
  { name: "model", aliases: ["m"], usage: "/model [provider/model]", description: "切换模型", source: "builtin", supported: true, hint: null },
  { name: "compact", aliases: [], usage: "/compact [instructions]", description: "压缩上下文", source: "builtin", supported: true, hint: null },
  { name: "export", aliases: [], usage: "/export", description: "导出会话", source: "builtin", supported: true, hint: null },
  { name: "help", aliases: [], usage: "/help", description: "列出内置命令", source: "builtin", supported: true, hint: null },
  { name: "tree", aliases: [], usage: "/tree <entryId>", description: "回到指定用户消息之前（同会话原地换叶）", source: "builtin", supported: true, hint: null },
  { name: "share", aliases: [], usage: "/share", description: "分享", source: "builtin", supported: false, hint: "用导出/分享" },
  { name: "skill:review", description: "审代码", source: "skill", sourceInfo: { path: "/x" } },
  { name: "my-template", description: null, source: "prompt", sourceInfo: null },
];

// ---------- 解析矩阵 ----------
check("解析 name", parseNativeSlash("/compact", COMMANDS)?.name === "compact");
check(
  "解析 alias（aliases 命中即算 builtin）",
  parseNativeSlash("/m gpt/x", COMMANDS)?.name === "model" &&
    parseNativeSlash("/m gpt/x", COMMANDS)?.args === "gpt/x",
);
check("解析带参（多 token 原样拼回）", parseNativeSlash("/compact 只保留 结论", COMMANDS)?.args === "只保留 结论");
check("去前后空白 + 大小写不敏感", parseNativeSlash("  /MODEL gpt/x ", COMMANDS)?.name === "model");
check("未知命令 → null", parseNativeSlash("/nope", COMMANDS) === null);
check("扩展命令（skill/prompt）→ null", parseNativeSlash("/skill:review x", COMMANDS) === null && parseNativeSlash("/my-template", COMMANDS) === null);
check("普通文本 / 单独斜杠 → null", parseNativeSlash("hello /model", COMMANDS) === null && parseNativeSlash("/", COMMANDS) === null);
check("非字符串 → null", parseNativeSlash(null, COMMANDS) === null && parseNativeSlash(undefined, COMMANDS) === null);
check(
  "坏样本：把 builtin 行改成 source=prompt 后解析必须为 null（扩展命令现走斜杠命令路由，见 web-model）",
  parseNativeSlash("/compact", [{ ...COMMANDS[1], source: "prompt" }]) === null,
);

// ---------- 路由决策 ----------
const routeOf = (text, cmds = COMMANDS) => nativeSlashRoute(text, cmds);
check("supported → kind=command", routeOf("/compact 只保留结论")?.kind === "command");
check("tree（原地换叶）→ kind=command", routeOf("/tree u2")?.kind === "command");
check("unsupported → kind=unsupported", routeOf("/share")?.kind === "unsupported");
check("老服务端（命令表为空）→ null，行为不回归", routeOf("/compact", []) === null && routeOf("/tree u2", []) === null);
check("只有扩展项的表（老 hub 形状）→ null", routeOf("/skill:review", [COMMANDS[6]]) === null);
check("普通文本 → null", routeOf("正常的一句话") === null);
checkWithBadSample(
  "坏样本：supported 改成 false 后必须走 unsupported",
  (r) => r?.kind === "command",
  routeOf("/compact"),
  routeOf("/compact", COMMANDS.map((c) => (c.name === "compact" ? { ...c, supported: false } : c))),
);

// ---------- D22 Phase 1B：四类输入发送分流矩阵（表驱动 + 正/阴控） ----------
const D22_COMMANDS = [
  ...COMMANDS,
  {
    name: "auto",
    description: "pi-auto 开关",
    source: "extension",
    subcommands: [{ value: "on", description: "开启" }, { value: "off", description: "关闭" }],
  },
  { name: "any-plugin", description: "任意后端插件命令", source: "extension", subcommands: ["alpha", "beta"] },
];

const SEND_MATRIX = [
  { name: "builtin supported → /command", text: "/compact 只保留 结论", expect: { action: "command", endpoint: "command", text: "/compact 只保留 结论" } },
  { name: "builtin alias → /command", text: "/m gpt/x", expect: { action: "command", endpoint: "command", text: "/m gpt/x" } },
  { name: "builtin 大小写 → /command", text: "/MODEL gpt/x", expect: { action: "command", endpoint: "command", text: "/MODEL gpt/x" } },
  { name: "builtin supported:false → 本地 hint 不发请求", text: "/share", expect: { action: "hint", endpoint: null, text: "/share" } },
  { name: "extension 原文含空格/引号不拆不改 → /command", text: '/auto  "a  b" \'c\'', expect: { action: "command", endpoint: "command", text: '/auto  "a  b" \'c\'' } },
  { name: "extension 多 token 参数原样 → /command", text: "/auto on  --flag \"x y\"", expect: { action: "command", endpoint: "command", text: "/auto on  --flag \"x y\"" } },
  { name: "extension 任意名字不硬编码 → /command", text: "/any-plugin alpha", expect: { action: "command", endpoint: "command", text: "/any-plugin alpha" } },
  { name: "首尾空白只 trim，内部原文不动", text: '  /auto  "x  y"  ', expect: { action: "command", endpoint: "command", text: '/auto  "x  y"' } },
  { name: "prompt 模板不拦截 → /prompt", text: "/my-template 参数", expect: { action: "prompt", endpoint: "prompt", text: "/my-template 参数" } },
  { name: "skill 不拦截 → /prompt", text: "/skill:review src/a.js", expect: { action: "prompt", endpoint: "prompt", text: "/skill:review src/a.js" } },
  { name: "未知 /xxx 不拦截 → /prompt", text: "/nope x y", expect: { action: "prompt", endpoint: "prompt", text: "/nope x y" } },
  { name: "普通文本里的 / 不误判 → /prompt", text: "hello /auto on", expect: { action: "prompt", endpoint: "prompt", text: "hello /auto on" } },
  { name: "bare / → /prompt", text: "/", expect: { action: "prompt", endpoint: "prompt", text: "/" } },
  { name: "带图/附件：builtin 不走命令 → /prompt", text: "/model gpt/x", attachments: true, expect: { action: "prompt", endpoint: "prompt", text: "/model gpt/x" } },
  { name: "带图/附件：extension 不走命令 → /prompt", text: "/auto on", attachments: true, expect: { action: "prompt", endpoint: "prompt", text: "/auto on" } },
  { name: "带图/附件：unsupported 也不弹 hint → /prompt", text: "/share", attachments: true, expect: { action: "prompt", endpoint: "prompt", text: "/share" } },
  { name: "空命令表 → /prompt 降级", text: "/auto on", commands: [], expect: { action: "prompt", endpoint: "prompt", text: "/auto on" } },
];
for (const row of SEND_MATRIX) {
  const got = planSlashSend(row.text, row.commands ?? D22_COMMANDS, { hasAttachments: row.attachments === true });
  const ok = got.action === row.expect.action && got.endpoint === row.expect.endpoint && got.text === row.expect.text;
  check(`D22 分流：${row.name}`, ok, JSON.stringify(got));
}
check(
  "D22 分流阴控：extension 行改成 prompt 后同一输入必须退回 /prompt（非恒真）",
  planSlashSend("/auto on", D22_COMMANDS.map((c) => (c.name === "auto" ? { ...c, source: "prompt" } : c))).action === "prompt",
);
check(
  "D22 分流阴控：不支持项绝不能判成 command（hint 与 command 互斥）",
  planSlashSend("/share", D22_COMMANDS).action === "hint" && planSlashSend("/share", D22_COMMANDS).endpoint === null,
);

// ---------- D22 Phase 1B：候选只消费后端字段 / 原样透传 subcommands / 坏元数据不抛 ----------
{
  const backendCmd = {
    name: "any-plugin",
    source: "extension",
    aliases: ["ap"],
    usage: "/any-plugin <sub>",
    description: "后端描述",
    subcommands: [{ value: "alpha", description: "阿" }, { value: "beta", description: "贝" }],
  };
  const cands = slashCandidates([backendCmd], "");
  check(
    "候选原样透传后端字段（name/source/description/aliases/usage/subcommands）",
    cands.length === 1 && cands[0] === backendCmd && cands[0].aliases === backendCmd.aliases &&
      cands[0].usage === backendCmd.usage && cands[0].subcommands === backendCmd.subcommands,
  );
  const args = slashArgumentCandidates(backendCmd, "");
  check(
    "子命令候选来自任意后端插件字段（不硬编码 auto/timer）",
    args.map((x) => x.value).join(",") === "alpha,beta" &&
      args.every((x) => x.command === "any-plugin" && x.source === "extension") &&
      args[0].description === "阿",
  );
  check(
    "坏 subcommands 元数据降级为空表不抛错",
    (() => {
      try {
        const dirty = [
          null, 42, "a b", "   ", {}, { value: "" }, { value: "a b" }, { value: 9 },
        ];
        return (
          slashArgumentCandidates({ name: "any-plugin", source: "extension", subcommands: dirty }, "").length === 0 &&
          slashArgumentCandidates({ name: "x", subcommands: "alpha|beta" }, "").length === 0 &&
          slashArgumentCandidates(null, "").length === 0
        );
      } catch {
        return false;
      }
    })(),
  );
  const BAD_TABLES = [
    null, undefined, "x", 42, {},
    [null, undefined, 42, "x", {}, { name: null }, { name: "ok", aliases: "oops", subcommands: "bad" }],
  ];
  check(
    "坏命令表：slashCandidates / slashCompletionAt / slashArgumentCandidates 一律不抛错",
    (() => {
      try {
        return BAD_TABLES.every((table) => {
          const candidates = slashCandidates(table, "");
          const args = slashArgumentCandidates({ name: "x", subcommands: table }, "");
          return Array.isArray(candidates) && Array.isArray(args) &&
            candidates.every((c) => c && typeof c === "object" && c.name === "ok") &&
            args.every((a) => typeof a.value === "string" && a.value.trim() && !/\s/.test(a.value)) &&
            slashCompletionAt("/any-plugin ", 12, table) === null &&
            slashCompletionAt("/anything x", 11, table) === null;
        });
      } catch {
        return false;
      }
    })(),
  );
  const comp = slashCompletionAt("/any-plugin al", 14, [backendCmd]);
  check(
    "slashCompletionAt 后端候选上下文：任意插件名 + 参数前缀",
    comp?.kind === "argument" && comp.command === "any-plugin" && comp.prefix === "al" && comp.from === 12 && comp.to === 14,
  );
}

// ---------- D22 Phase 1B：ui_notify 五类通用处理/忽略，不抛不阻断 ----------
const UI_NOTIFY_CASES = [
  { name: "notify message → toast", ev: { type: "ui_notify", method: "notify", message: "命令完成", level: "info" }, handled: true, toast: "命令完成" },
  { name: "notify text 兜底 → toast", ev: { type: "ui_notify", method: "notify", text: "仅 text" }, handled: true, toast: "仅 text" },
  { name: "notify 缺字段 → 忽略不抛", ev: { type: "ui_notify", method: "notify" }, handled: false, toast: null },
  { name: "setStatus 忽略不阻断", ev: { type: "ui_notify", method: "setStatus", statusKey: "k", statusText: "运行中" }, handled: false, toast: null },
  { name: "setWidget 忽略不阻断", ev: { type: "ui_notify", method: "setWidget", widgetKey: "w", widgetLines: ["a", "b"] }, handled: false, toast: null },
  { name: "setTitle 忽略不阻断", ev: { type: "ui_notify", method: "setTitle", title: "新标题" }, handled: false, toast: null },
  { name: "set_editor_text 忽略不阻断", ev: { type: "ui_notify", method: "set_editor_text", text: "编辑器文本" }, handled: false, toast: null },
  { name: "未知 method 忽略不抛", ev: { type: "ui_notify", method: "futureMethod", message: "x" }, handled: false, toast: null },
  { name: "旧服务端缺 method → 有文案仍 toast", ev: { type: "ui_notify", message: "旧通知" }, handled: true, toast: "旧通知" },
  { name: "非字符串 message/text 不抛", ev: { type: "ui_notify", method: "notify", message: { bad: 1 }, text: 9 }, handled: false, toast: null },
  { name: "null / 非对象事件不抛", ev: null, handled: false, toast: null },
];
for (const row of UI_NOTIFY_CASES) {
  let captured = [];
  let result = null;
  let threw = false;
  try {
    result = applyUiNotify(row.ev, (msg) => captured.push(msg));
  } catch {
    threw = true;
  }
  const ok = !threw && result?.handled === row.handled && result?.toast === row.toast &&
    captured.length === (row.toast === null ? 0 : 1) &&
    (row.toast === null || captured[0] === row.toast) &&
    uiNotifyToastText(row.ev) === row.toast;
  check(`ui_notify：${row.name}`, ok, threw ? "threw" : JSON.stringify({ result, captured }));
}
{
  let afterOk = false;
  let swallowed = false;
  try {
    const r = applyUiNotify({ type: "ui_notify", method: "notify", message: "boom" }, () => { throw new Error("dom-toast-failed"); });
    swallowed = r.handled === true && r.toast === "boom";
    const next = applyUiNotify({ type: "ui_notify", method: "setTitle", title: "不会抛" }, () => { throw new Error("should-not-run"); });
    afterOk = next.handled === false;
  } catch {
    swallowed = false;
  }
  check("ui_notify：toast 本身抛错被吞，后续通知/事件/发送不受影响", swallowed && afterOk);
}
{
  const appSrc = readFileSync(new URL("../packages/web/app.js", import.meta.url), "utf8");
  const composerSrc = readFileSync(new URL("../packages/web/composer.js", import.meta.url), "utf8");
  check(
    "接线：app.js ui_notify 走 applyUiNotify 通用处理（不直接裸 toast）",
    /case "ui_notify":\s*\{[\s\S]{0,220}applyUiNotify\(ev, net\.toast\)/.test(appSrc) &&
      !/case "ui_notify":[\s\S]{0,120}net\.toast\(ev\./.test(appSrc),
  );
  check(
    "接线：composer.js send 走 planSlashSend 并原样把 slashPlan.text 交给 /command",
    composerSrc.includes("planSlashSend(text") &&
      composerSrc.includes("runNativeSlash(slashPlan.route, input, slashPlan.text)") &&
      !composerSrc.includes("nativeSlashRoute(text, await loadCommands())"),
  );
}

// ---------- 候选过滤 ----------
const names = (list) => list.map((c) => c.name).join(",");
check(
  "候选不含 unsupported（扩展命令仍在候选里）",
  names(slashCandidates(COMMANDS, "")) === "model,compact,export,help,tree,skill:review,my-template",
  names(slashCandidates(COMMANDS, "")),
);
check("候选按前缀/子串过滤", names(slashCandidates(COMMANDS, "co")) === "compact");
// client-audit P0-2：扩展命令（source=extension）与子串匹配（非仅前缀）也和 android 同口径
const EXT_COMMANDS = [
  ...COMMANDS,
  {
    name: "auto",
    description: "pi-auto 开关",
    source: "extension",
    subcommands: [
      { value: "on", description: "开启" },
      { value: "off", description: "关闭" },
      { value: "status", description: "查看状态" },
    ],
  },
];
check(
  "扩展命令 source=extension 路由为命令并保留参数",
  parseNativeSlash("/auto on", EXT_COMMANDS)?.name === "auto" &&
    parseNativeSlash("/auto on", EXT_COMMANDS)?.args === "on" &&
    routeOf("/auto on", EXT_COMMANDS)?.kind === "command",
);
check("候选子串匹配（odel 命中 model）", names(slashCandidates(EXT_COMMANDS, "odel")) === "model");
check(
  "候选缺 supported 字段视为可用",
  names(slashCandidates([{ name: "legacy", source: "extension" }], "")) === "legacy",
);
check("候选 limit", slashCandidates(COMMANDS, "", 2).length === 2);
check("候选保持服务端顺序（builtin 在前）", slashCandidates(COMMANDS, "")[0].name === "model");
checkWithBadSample(
  "坏样本：未过滤的表里确实有 unsupported（证明过滤断言非恒真）",
  (list) => !list.some((c) => c.supported === false),
  slashCandidates(COMMANDS, ""),
  COMMANDS,
);
check("来源文案：builtin → 内置", slashSourceLabel("builtin") === "内置");
check("来源文案：其它 source 原样", slashSourceLabel("skill") === "skill" && slashSourceLabel(null) === "");

// ---------- /help 本地渲染 ----------
{
  const text = nativeHelpText(COMMANDS);
  check(
    "/help 只列 supported 并带 usage",
    text.includes("/model [provider/model]") && text.includes("/help") && text.includes("/tree <entryId>") && !text.includes("/share"),
    text.split("\n").slice(0, 2).join(" | "),
  );
  check("老服务端 /空表 → 可读兜底", nativeHelpText([]).includes("升级"));
}

// ---------- `/model` 无参的清单（F1-2 / V-2） ----------
{
  // 服务端 `/command` 的真实形状（DEVICE-VERIFY §3：current + 8 个模型）
  const MODELS = [
    "custom.ustc-pool/ustc-dsf",
    "deepseek/deepseek-flash",
    "anthropic/claude-sonnet-4.5",
    "openai/gpt-5.1",
    "google/gemini-3-pro",
    "xai/grok-4",
    "moonshot/kimi-k2",
    "zhipu/glm-4.6",
  ];
  const RESULT = { command: "model", current: MODELS[0], list: MODELS, message: `当前模型 ${MODELS[0]}` };
  const text = nativeModelListText(RESULT.message, RESULT.list);
  const names = MODELS.filter((m) => text.includes(m)).length;
  check("模型清单真渲染出名字（≥2 个）", names >= 2, `命中 ${names} 个：${text}`);
  check("模型清单带总数（共 8）", text.includes("8 个"), text);
  checkWithBadSample(
    "坏样本：丢掉 list 只留 message 时不得命中 ≥2 个名字",
    (t) => MODELS.filter((m) => t.includes(m)).length >= 2,
    text,
    nativeModelListText(RESULT.message, []),
  );
  check("清单截断到 4 个 + 省略号", text.split("：").pop().split("、").length === 4 && text.endsWith("…"), text);
  check("少于上限时不挂省略号", nativeModelListText("当前模型 a/b", ["a/b", "c/d"]).endsWith("2 个：a/b、c/d"));
  check("没有清单时保持服务端原文", nativeModelListText(RESULT.message, []) === RESULT.message);
  check("老服务端（无 message）→ 可读兜底", nativeModelListText(null, MODELS).startsWith("当前会话还没选模型；可用 8 个："));
  // app.js 必须真的走这条渲染（不是只把函数摆在 model.js 里）
  // 拆模块后 send()/refreshAfterNativeStateChange() 住在 web/composer.js（decouple-r3 §2.3）。
  const appSrc = readFileSync(new URL("../packages/web/composer.js", import.meta.url), "utf8");
  const refreshBody = appSrc.slice(
    appSrc.indexOf("async function refreshAfterNativeStateChange("),
    appSrc.indexOf("async function stop("),
  );
  check(
    "app.js 的 refreshAfterNativeStateChange 用 result.list 渲染清单",
    refreshBody.includes("nativeModelListText(") && refreshBody.includes("result.list"),
    refreshBody.includes("nativeModelListText(") ? "已接线" : "未接线",
  );
}

// ---------- composer.loadCommands：内存 TTL 复查 + 失败不缓存空表（按报告最小实现） ----------
{
  const ls = new Map();
  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({
      style: {},
      dataset: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {},
      append() {},
      querySelector: () => null,
    }),
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
    body: { append() {} },
  };
  globalThis.window = { addEventListener() {}, matchMedia: () => ({ matches: false }), innerHeight: 800 };
  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k),
  };
  const { loadCommands, invalidateCommands } = await import("../packages/web/composer.js");
  const { state, STORE_KEYS, COMMAND_TTL_MS } = await import("../packages/web/state.js");
  state.commands = null;
  state.commandsAt = 0;
  localStorage.removeItem(STORE_KEYS.commands);
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched += 1;
    throw new Error("offline");
  };
  const first = await loadCommands();
  check(
    "loadCommands 失败不缓存空表（state.commands 保持 null，本次调用降级返回 []）",
    first.length === 0 && state.commands === null && fetched === 1,
    `fetched=${fetched} state=${JSON.stringify(state.commands)}`,
  );
  globalThis.fetch = async () => {
    fetched += 1;
    return { ok: true, status: 200, text: async () => JSON.stringify({ commands: [{ name: "auto", source: "extension" }] }) };
  };
  const second = await loadCommands();
  check(
    "loadCommands 失败后下次重试成功并落地命令表 + 内存 at 时间戳",
    fetched === 2 && state.commands?.length === 1 && state.commandsAt > 0 && second[0]?.name === "auto",
    `fetched=${fetched} state=${JSON.stringify(state.commands)} at=${state.commandsAt}`,
  );
  const realNow = Date.now;
  try {
    Date.now = () => state.commandsAt + 1000;
    const hit = await loadCommands();
    check("loadCommands 内存命中且未过期不发请求", fetched === 2 && hit.length === 1 && hit[0]?.name === "auto", `fetched=${fetched}`);
    const beforeAt = state.commandsAt;
    Date.now = () => beforeAt + COMMAND_TTL_MS + 1;
    globalThis.fetch = async () => {
      fetched += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ commands: [{ name: "fresh", source: "extension" }] }) };
    };
    const refreshed = await loadCommands();
    check(
      "loadCommands 内存命中过期后复查 TTL 并重拉（不永远吃旧命令表）",
      fetched === 3 && refreshed[0]?.name === "fresh" && state.commandsAt > beforeAt,
      `fetched=${fetched} decoded=${JSON.stringify(refreshed.map((c) => c.name))} at=${beforeAt}→${state.commandsAt}`,
    );
    invalidateCommands();
    check("换会话/收到新增事件时内存与持久缓存一起失效", !state.commands && !localStorage.getItem(STORE_KEYS.commands));
    // 非法/丢失的时间戳不能让旧命令永久有效，包括浏览器时钟回拨。
    state.commands = [{ name: "undated" }];
    state.commandsAt = 0;
    localStorage.setItem(STORE_KEYS.commands, JSON.stringify({ at: Date.now() + 60000, items: [{ name: "future" }] }));
    const recovered = await loadCommands();
    check("内存缺时间戳、持久缓存来自未来均重新取表", fetched === 4 && recovered[0]?.name === "fresh");
    invalidateCommands();
    const previous = Promise.withResolvers();
    globalThis.fetch = () => previous.promise;
    const stale = loadCommands();
    invalidateCommands();
    const reply = (name) => ({ ok: true, status: 200, text: async () => JSON.stringify({ commands: [{ name }] }) });
    let count = 0;
    globalThis.fetch = async () => { count++; return reply("current"); };
    await Promise.all([loadCommands(), loadCommands()]);
    previous.resolve(reply("old"));
    await stale;
    check("同批只拉一次，失效前的旧响应不得覆盖新命令表", count === 1 && state.commands?.[0]?.name === "current" &&
      JSON.parse(localStorage.getItem(STORE_KEYS.commands))?.items[0].name === "current");
  } finally {
    Date.now = realNow;
  }
}

console.log(`\n${failures === 0 ? "PASS" : "FAIL"} web-slash: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
