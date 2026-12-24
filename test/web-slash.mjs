#!/usr/bin/env node
// native-slash-r1 网页侧契约：`web/model.js` 的解析 / 路由决策 / 候选过滤。
//
// 纯函数单测（不碰 DOM）：app.js 的 `send()`、`updateSlash()`、`toast()` 都直接调用这些函数，
// 所以这里覆盖的就是真实分流逻辑。每条断言配坏样本自证（坏样本必须判红）。
import {
  nativeHelpText,
  nativeModelListText,
  nativeSlashRoute,
  parseNativeSlash,
  slashCandidates,
  slashSourceLabel,
} from "../../pi-hub-web/model.js";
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
  const appSrc = readFileSync(new URL("../../pi-hub-web/composer.js", import.meta.url), "utf8");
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

console.log(`\n${failures === 0 ? "PASS" : "FAIL"} web-slash: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
