#!/usr/bin/env node
// native-slash-r1 服务端契约：builtin 命令表 / 解析 / 分派 payload / 错误码 / 命令表合并。
//
// 纯单测：`runNativeCommand` 只依赖注入的假 session.command 与 hooks，**不 spawn 真 pi**。
// 每条断言都配坏样本自证（喂一份故意做坏的样本必须判红），证明断言不是恒真。
import fs from "node:fs";
import path from "node:path";

import {
  BUILTIN_COMMANDS,
  NativeCommandError,
  builtinCommandRows,
  checkNativeCommand,
  mapCompactFailure,
  mergeCommands,
  parseExtensionCommand,
  parseNativeSlash,
  runNativeCommand,
} from "../src/native-commands.mjs";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：同一个 assertion 在真样本上必须 true、在坏样本上必须 false。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const goodOk = assertion(good) === true;
  const badRed = assertion(bad) === false;
  check(`${name}（坏样本自证：${badRed ? "红" : "恒真 ✗"}）`, goodOk && badRed, detail);
};

// ---------- 假 session / 假 hooks ----------
const STATE = {
  model: { provider: "anthropic", id: "claude-sonnet-4" },
  thinkingLevel: "medium",
  sessionName: "旧标题",
  sessionId: "sid-old",
  sessionFile: null,
  cwd: "/tmp/proj",
};

const RESPONSES = {
  get_state: () => ({ ...STATE }),
  get_available_models: () => ({
    models: [
      { provider: "anthropic", id: "claude-sonnet-4" },
      { provider: "openai", id: "gpt-5" },
      { id: "bare-model" },
    ],
  }),
  get_available_thinking_levels: () => ({ levels: ["off", "low", "medium", "high"] }),
  set_model: (payload) => ({ provider: payload.provider, id: payload.modelId }),
  set_thinking_level: () => ({}),
  set_session_name: () => ({}),
  compact: () => ({ summary: "s", firstKeptEntryId: "e1", tokensBefore: 1200, estimatedTokensAfter: 300 }),
  get_last_assistant_text: () => ({ text: "最后一条回答" }),
  clear_queue: () => ({ steering: ["先改测试"], followUp: ["再跑一遍"] }),
  abort: () => ({}),
};

function fakeSession(overrides = {}) {
  const calls = [];
  return {
    calls,
    async command(name, payload) {
      calls.push({ name, payload });
      const reply = overrides[name] ?? RESPONSES[name];
      if (reply instanceof Error) throw reply;
      if (typeof reply === "function") return reply(payload);
      return reply ?? {};
    },
  };
}

function fakeHooks(overrides = {}) {
  const calls = { fork: [], tree: [], resume: [], export: 0, stats: 0, settings: 0, changelog: 0, newSession: 0 };
  return {
    calls,
    fork: async (payload) => {
      calls.fork.push(payload);
      return { cancelled: false, text: "被分叉的原问题", session: { sessionId: "sid-new" } };
    },
    tree: async (payload) => {
      calls.tree.push(payload);
      return { entryId: payload.entryId, text: "要回到的那句", leafId: "u0", message: "已回到该消息之前（同会话原地换叶）" };
    },
    export: async () => {
      calls.export += 1;
      return { path: "/tmp/uploads/exports/sid-old-1.html", size: 42 };
    },
    stats: async () => {
      calls.stats += 1;
      return { userMessages: 2, assistantMessages: 3, toolCalls: 1, contextUsage: { percent: 12.6 } };
    },
    newSession: async () => {
      calls.newSession += 1;
      return { session: { id: "sid-created", cwd: "/tmp/proj" }, message: "已新建会话" };
    },
    resume: async (payload) => {
      calls.resume.push(payload);
      return { session: { id: payload.sessionId }, message: `已打开会话 ${payload.sessionId}` };
    },
    settings: async () => {
      calls.settings += 1;
      return { settings: { maxLive: 4 }, effective: { value: 4, source: "settings" } };
    },
    changelog: async () => {
      calls.changelog += 1;
      return [{ version: "0.85.4", date: "2026-12-27", title: "测试更新", items: ["改动一", "改动二", "改动三", "改动四"] }];
    },
    ...overrides,
  };
}

const run = (text, { session = fakeSession(), hooks = fakeHooks() } = {}) => runNativeCommand({ session, text, hooks });

async function expectError(text, code, { hooks } = {}) {
  try {
    await run(text, { hooks });
    return null;
  } catch (err) {
    return err instanceof NativeCommandError && err.status === 400 && err.code === code ? err : { wrongError: err };
  }
}

// ---------- ① 表完整性 ----------
const EXPECTED_SUPPORTED = [
  "model",
  "thinking",
  "name",
  "compact",
  "fork",
  "tree",
  "clone",
  "export",
  "copy",
  "session",
  "clear",
  "abort",
  "help",
  "new",
  "resume",
  "settings",
  "changelog",
  "share",
];
const EXPECTED_UNSUPPORTED = [
  "hotkeys",
  "reload",
  "login",
  "logout",
  "quit",
  "mcp",
  "trust",
  "llama",
  "scoped-models",
  "import",
  "bug",
];

const names = BUILTIN_COMMANDS.map((c) => c.name);
check(
  "表覆盖 18 条 supported",
  BUILTIN_COMMANDS.filter((c) => c.supported !== false).map((c) => c.name).join(",") === EXPECTED_SUPPORTED.join(","),
  names.join(","),
);
check(
  "表覆盖 11 条 unsupported",
  BUILTIN_COMMANDS.filter((c) => c.supported === false).map((c) => c.name).join(",") === EXPECTED_UNSUPPORTED.join(","),
);
check(
  "每行都有 usage/description，名字唯一；supported 行才有 action",
  new Set(names).size === names.length &&
    BUILTIN_COMMANDS.every((c) => c.usage?.startsWith("/") && c.description) &&
    BUILTIN_COMMANDS.every((c) => (c.supported !== false) === Boolean(c.action)),
  names.join(","),
);
check(
  "unsupported 每条都有中文 hint",
  BUILTIN_COMMANDS.filter((c) => c.supported === false).every((c) => typeof c.hint === "string" && c.hint.length >= 4),
);

// ---------- ② 每条 supported 命令的分派 payload ----------
{
  const session = fakeSession();
  const result = await run("/model gpt/x", { session });
  check(
    "/model 有参 → set_model {provider,modelId}",
    session.calls.length === 1 &&
      session.calls[0].name === "set_model" &&
      session.calls[0].payload.provider === "gpt" &&
      session.calls[0].payload.modelId === "x" &&
      result.model === "gpt/x",
    JSON.stringify(session.calls),
  );
}
{
  const session = fakeSession();
  const result = await run("/model", { session });
  check("/model 保留 id 内的斜线", (await run("/model a/b/c")).model === "a/b/c");
  const called = session.calls.map((c) => c.name).sort().join(",");
  check(
    "/model 无参 → 只读 get_state + get_available_models",
    called === "get_available_models,get_state" &&
      result.current === "anthropic/claude-sonnet-4" &&
      result.list.join(",") === "anthropic/claude-sonnet-4,openai/gpt-5,bare-model",
    `${called} current=${result.current}`,
  );
}
{
  const session = fakeSession();
  const result = await run("/thinking high", { session });
  const set = session.calls.find((c) => c.name === "set_thinking_level");
  check(
    "/thinking 有参 → 先校验档位再 set_thinking_level",
    session.calls[0]?.name === "get_available_thinking_levels" &&
      set?.payload.level === "high" &&
      result.level === "high",
    JSON.stringify(session.calls),
  );
}
{
  const session = fakeSession();
  const result = await run("/thinking", { session });
  check(
    "/thinking 无参 → get_state + levels（当前 + 可用档）",
    result.level === "medium" && result.levels.join(",") === "off,low,medium,high" && session.calls.length === 2,
    JSON.stringify(result),
  );
}
{
  const session = fakeSession();
  const result = await run("/name 新标题", { session });
  check(
    "/name 有参 → set_session_name {name}",
    session.calls.length === 1 &&
      session.calls[0].name === "set_session_name" &&
      session.calls[0].payload.name === "新标题" &&
      result.name === "新标题",
    JSON.stringify(session.calls),
  );
}
{
  const session = fakeSession();
  const result = await run("/name", { session });
  check("/name 无参 → 读 get_state 的标题", result.name === "旧标题" && session.calls[0].name === "get_state");
}
{
  const session = fakeSession();
  const result = await run("/compact 只保留结论", { session });
  check(
    "/compact 带参 → compact {customInstructions}",
    session.calls[0]?.name === "compact" &&
      session.calls[0].payload.customInstructions === "只保留结论" &&
      result.message.includes("1200"),
    JSON.stringify(session.calls),
  );
}
{
  const session = fakeSession();
  await run("/compact", { session });
  check("/compact 无参 → compact {}（不带自定义指令）", JSON.stringify(session.calls[0]?.payload) === "{}");
}
{
  // F1-1：pi 在上下文还不够长时回 `Nothing to compact` ⇒ 409 + compact_unavailable，不是 500。
  const session = fakeSession({ compact: new Error("Nothing to compact") });
  const err = await run("/compact", { session }).catch((e) => e);
  check(
    "/compact 前置条件失败 → 409 compact_unavailable（带中文 hint）",
    err instanceof NativeCommandError &&
      err.status === 409 &&
      err.code === "compact_unavailable" &&
      /先发一条消息/.test(err.hint ?? ""),
    JSON.stringify({ status: err.status, code: err.code, hint: err.hint }),
  );
}
{
  // 坏样本自证：别的失败不许被误映射成 409（真故障会被当成「没什么可压」）。
  const timeout = new Error("rpc timeout");
  const mapped = new Error("Nothing to compact");
  check(
    "mapCompactFailure 只认 Nothing to compact",
    mapCompactFailure(timeout) === timeout && mapCompactFailure(mapped)?.status === 409,
    `${mapCompactFailure(timeout)?.status}/${mapCompactFailure(mapped)?.status}`,
  );
}
{
  const hooks = fakeHooks();
  const result = await run("/fork entry-1", { hooks });
  check(
    "/fork <entryId> → hooks.fork({entryId})",
    hooks.calls.fork.length === 1 &&
      hooks.calls.fork[0].entryId === "entry-1" &&
      result.session?.sessionId === "sid-new",
    JSON.stringify(hooks.calls.fork),
  );
}
{
  const hooks = fakeHooks();
  const result = await run("/tree entry-2", { hooks });
  check(
    "/tree <entryId> → hooks.tree({entryId}) 且回传 entryId/text/leafId/message",
    hooks.calls.tree.length === 1 &&
      hooks.calls.tree[0].entryId === "entry-2" &&
      result.ok === true &&
      result.command === "tree" &&
      result.entryId === "entry-2" &&
      result.text === "要回到的那句" &&
      result.leafId === "u0" &&
      typeof result.message === "string",
    JSON.stringify({ calls: hooks.calls.tree, result }),
  );
  check("/tree 不碰 hooks.fork（原地换叶，不新建会话）", hooks.calls.fork.length === 0, JSON.stringify(hooks.calls.fork));
}
{
  // hooks.tree 缺失（未注入）⇒ 409 unsupported_native_command + hint（诚实降级）
  const hooks = fakeHooks({ tree: undefined });
  const err = await run("/tree entry-2", { hooks }).catch((e) => e);
  check(
    "/tree 缺少 hooks.tree → 409 unsupported_native_command + hint",
    err instanceof NativeCommandError && err.status === 409 && err.code === "unsupported_native_command" && typeof err.hint === "string" && err.hint.length > 0,
    JSON.stringify({ status: err.status, code: err.code, hint: err.hint }),
  );
  check("hooks.tree 缺失时不碰 fork", hooks.calls.fork.length === 0, JSON.stringify(hooks.calls.fork));
}
{
  const hooks = fakeHooks();
  await run("/clone", { hooks });
  check("/clone → hooks.fork({clone:true})", JSON.stringify(hooks.calls.fork[0]) === '{"clone":true}');
}
{
  const hooks = fakeHooks();
  const result = await run("/export", { hooks });
  check(
    "/export → hooks.export() 回 path/size",
    hooks.calls.export === 1 && result.path.endsWith("sid-old-1.html") && result.size === 42,
    JSON.stringify(result),
  );
}
{
  const session = fakeSession();
  const result = await run("/copy", { session });
  check(
    "/copy → get_last_assistant_text → {text}",
    session.calls[0]?.name === "get_last_assistant_text" && result.text === "最后一条回答",
  );
}
{
  const hooks = fakeHooks();
  const result = await run("/session", { hooks });
  check(
    "/session → hooks.stats() → {stats}",
    hooks.calls.stats === 1 && result.stats.userMessages === 2 && result.message.includes("上下文 13%"),
    JSON.stringify(result),
  );
}
{
  const session = fakeSession();
  const result = await run("/clear", { session });
  check(
    "/clear → clear_queue → {steering,followUp,removed}",
    session.calls[0]?.name === "clear_queue" &&
      result.steering.length === 1 &&
      result.followUp.length === 1 &&
      result.removed === 2,
    JSON.stringify(result),
  );
}
{
  const session = fakeSession();
  await run("/abort", { session });
  check("/abort → abort {}", session.calls[0]?.name === "abort" && JSON.stringify(session.calls[0].payload) === "{}");
}
{
  const hooks = fakeHooks();
  const result = await run("/new", { hooks });
  check(
    "/new → hooks.newSession() 回新会话（不碰 pi prompt）",
    hooks.calls.newSession === 1 &&
      result.ok === true &&
      result.command === "new" &&
      result.session?.id === "sid-created" &&
      result.message === "已新建会话",
    JSON.stringify(result),
  );
  const missing = fakeHooks({ newSession: undefined });
  const err = await run("/new", { hooks: missing }).catch((e) => e);
  check(
    "/new 缺少 hooks.newSession → 409 unsupported_native_command + hint",
    err instanceof NativeCommandError && err.status === 409 && err.code === "unsupported_native_command" && typeof err.hint === "string" && err.hint.length > 0,
    JSON.stringify({ status: err.status, code: err.code, hint: err.hint }),
  );
}
{
  const hooks = fakeHooks();
  const result = await run("/resume sid-other", { hooks });
  check(
    "/resume <sessionId> → hooks.resume({sessionId}) 回目标会话",
    hooks.calls.resume.length === 1 &&
      hooks.calls.resume[0].sessionId === "sid-other" &&
      result.ok === true &&
      result.command === "resume" &&
      result.session?.id === "sid-other",
    JSON.stringify(result),
  );
  const cancelled = await run("/resume sid-other", { hooks: fakeHooks({ resume: async () => ({ cancelled: true }) }) });
  check("/resume 被取消 → ok + 已取消恢复", cancelled.ok === true && cancelled.message === "已取消恢复", JSON.stringify(cancelled));
  const missing = fakeHooks({ resume: undefined });
  const err = await run("/resume sid-other", { hooks: missing }).catch((e) => e);
  check(
    "/resume 缺少 hooks.resume → 409 unsupported_native_command + hint",
    err instanceof NativeCommandError && err.status === 409 && err.code === "unsupported_native_command" && typeof err.hint === "string",
    JSON.stringify({ status: err.status, code: err.code, hint: err.hint }),
  );
}
{
  const hooks = fakeHooks();
  const result = await run("/settings", { hooks });
  check(
    "/settings → hooks.settings() 只读显示 hub 设置（maxLive + 生效来源 + 设置页提示）",
    hooks.calls.settings === 1 &&
      result.ok === true &&
      result.command === "settings" &&
      /maxLive=4/.test(result.message) &&
      /生效值 4（来源 settings）/.test(result.message) &&
      /设置页/.test(result.message),
    JSON.stringify(result),
  );
  const missing = fakeHooks({ settings: undefined });
  const err = await run("/settings", { hooks: missing }).catch((e) => e);
  check(
    "/settings 缺少 hooks.settings → 409 unsupported_native_command + hint",
    err instanceof NativeCommandError && err.status === 409 && err.code === "unsupported_native_command" && err.hint.includes("设置页"),
    JSON.stringify({ status: err.status, code: err.code, hint: err.hint }),
  );
}
{
  const hooks = fakeHooks();
  const result = await run("/changelog", { hooks });
  check(
    "/changelog → hooks.changelog() 格式化为最近更新（最多 3 条/版）",
    hooks.calls.changelog === 1 &&
      result.ok === true &&
      result.command === "changelog" &&
      /v0\.85\.4 测试更新：改动一；改动二；改动三/.test(result.message) &&
      !/改动四/.test(result.message) &&
      /关于/.test(result.message),
    JSON.stringify(result),
  );
  const empty = await run("/changelog", { hooks: fakeHooks({ changelog: async () => [] }) });
  check("/changelog 空列表 → ok + 空提示", empty.ok === true && /还没有可显示的更新内容/.test(empty.message), JSON.stringify(empty));
  const missing = fakeHooks({ changelog: undefined });
  const err = await run("/changelog", { hooks: missing }).catch((e) => e);
  check(
    "/changelog 缺少 hooks.changelog → 409 unsupported_native_command + hint",
    err instanceof NativeCommandError && err.status === 409 && err.code === "unsupported_native_command" && err.hint.includes("关于"),
    JSON.stringify({ status: err.status, code: err.code, hint: err.hint }),
  );
}
{
  const hooks = fakeHooks();
  const result = await run("/share", { hooks });
  check(
    "/share → 复用 hooks.export() 生成可分享文件回 path/size",
    hooks.calls.export === 1 &&
      result.ok === true &&
      result.command === "share" &&
      result.path.endsWith("sid-old-1.html") &&
      result.size === 42 &&
      /可分享文件/.test(result.message),
    JSON.stringify(result),
  );
  const missing = fakeHooks({ export: undefined });
  const err = await run("/share", { hooks: missing }).catch((e) => e);
  check(
    "/share 缺少 hooks.export → 409 unsupported_native_command + hint",
    err instanceof NativeCommandError && err.status === 409 && err.code === "unsupported_native_command" && err.hint.includes("分享"),
    JSON.stringify({ status: err.status, code: err.code, hint: err.hint }),
  );
}
{
  const result = await runNativeCommand({ text: "/help" }); // 不传 session：/help 不需要会话
  check(
    "/help → 返回命令表（不需要会话）",
    result.command === "help" && result.list.length === BUILTIN_COMMANDS.length && result.list[0].source === "builtin",
  );
}

// ---------- ③ unsupported 逐条 400 + code + hint ----------
{
  const bad = [];
  for (const cmd of BUILTIN_COMMANDS.filter((c) => c.supported === false)) {
    const err = await expectError(`/${cmd.name}`, "unsupported_native_command");
    if (!err || err.wrongError || err.hint !== cmd.hint) bad.push(`${cmd.name}:${err?.code ?? err?.wrongError?.message}`);
  }
  check(`11 条 unsupported 全部 400+unsupported_native_command+hint`, bad.length === 0, bad.join(","));
}

// ---------- ④/⑤ 未知命令与参数校验 ----------
{
  const err = await expectError("/nope", "unknown_native_command");
  check(
    "未知命令 → unknown_native_command（hint 指向普通消息）",
    err && !err.wrongError && err.hint.includes("普通消息"),
    JSON.stringify(err?.code ?? err?.wrongError?.message),
  );
}
{
  const cases = [
    ["/export 参数", "invalid_command_args"],
    ["/model a//c", "invalid_command_args"],
    ["/model a b/c", "invalid_command_args"],
    ["/thinking 极高", "invalid_command_args"],
    ["/fork", "invalid_command_args"],
    ["/fork a b", "invalid_command_args"],
    ["/tree", "invalid_command_args"],
    ["/tree a b", "invalid_command_args"],
    ["/copy x", "invalid_command_args"],
    ["/new x", "invalid_command_args"],
    ["/resume", "invalid_command_args"],
    ["/resume a b", "invalid_command_args"],
    ["/settings x", "invalid_command_args"],
    ["/changelog x", "invalid_command_args"],
    ["/share x", "invalid_command_args"],
  ];
  const bad = [];
  for (const [text, code] of cases) {
    const err = await expectError(text, code);
    if (!err || err.wrongError) bad.push(`${text}→${err?.code ?? err?.wrongError?.message}`);
  }
  check("参数校验失败逐条 invalid_command_args", bad.length === 0, bad.join(" | "));
  const notSlash = await expectError("hello", "invalid_command_text");
  check("不以 / 开头 → invalid_command_text", Boolean(notSlash) && !notSlash.wrongError);
}

// ---------- 解析函数 ----------
{
  const parsed = parseNativeSlash("  /MODEL gpt/x  ");
  check("parseNativeSlash 去空白/大小写不敏感/保留参数", parsed?.name === "model" && parsed?.args === "gpt/x");
  check("parseNativeSlash 非 builtin → null", parseNativeSlash("/skill:foo") === null && parseNativeSlash("hello") === null);
  check(
    "checkNativeCommand 是 parse 的严格版（不合法抛错）",
    (() => {
      try {
        checkNativeCommand("/skill:foo");
        return false;
      } catch (err) {
        return err.code === "unknown_native_command";
      }
    })(),
  );
}

// ---------- ⑥ GET /v1/commands 合并 builtin 与扩展 ----------
{
  const extensions = [
    { name: "skill:review", description: "审代码", source: "skill", sourceInfo: { path: "/x" } },
    { name: "my-template", description: null, source: "prompt", sourceInfo: null },
  ];
  const merged = mergeCommands(extensions);
  const builtinCount = builtinCommandRows().length;
  check(
    "mergeCommands：builtin 在前，扩展项字段原样保留",
    merged.length === builtinCount + extensions.length &&
      merged.slice(0, builtinCount).every((c) => c.source === "builtin" && typeof c.supported === "boolean") &&
      JSON.stringify(merged[builtinCount]) === JSON.stringify(extensions[0]),
    `count=${merged.length}`,
  );
  const rows = builtinCommandRows();
  check(
    "builtin 行字段 = {name,aliases,usage,description,source,supported,hint}",
    rows.every(
      (r) =>
        JSON.stringify(Object.keys(r).sort()) ===
          JSON.stringify(["aliases", "description", "hint", "name", "source", "supported", "usage"].sort()) &&
        Array.isArray(r.aliases) &&
        (r.supported ? r.hint === null : typeof r.hint === "string" && r.hint.length > 0),
    ),
  );
  // 路由接线（不能只测纯函数）：/v1/commands 必须用 mergeCommands，/command 路由必须存在
  const serverSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/server.mjs"), "utf8");
  check(
    "server 路由接线：/v1/commands 用 mergeCommands、存在 leaf === \"command\"",
    /commands:\s*mergeCommands\(commands\)/.test(serverSrc) && /leaf === "command"/.test(serverSrc),
  );
  checkWithBadSample(
    "坏样本：去掉 mergeCommands 调用必须不满足接线断言",
    (src) => /commands:\s*mergeCommands\(commands\)/.test(src),
    serverSrc,
    serverSrc.replace("mergeCommands(commands)", "commands"),
  );
}

// ---------- ⑦ 反向样本：把一条 supported 改 false 必须红 ----------
{
  const clone = BUILTIN_COMMANDS.find((c) => c.name === "clone");
  check("反向样本前置：clone 原本 supported", clone.supported !== false);
  try {
    clone.supported = false;
    const err = await expectError("/clone", "unsupported_native_command");
    check("反向样本：clone 改成 false 后 /clone 必须红（unsupported）", Boolean(err) && !err.wrongError);
  } finally {
    clone.supported = true;
  }
  const again = await run("/clone");
  check("反向样本复原：clone 恢复后 /clone 又能执行", again.ok === true && again.command === "clone");
}

// ---------- ⑧ D22 Phase 1A：扩展命令解析 / /v1/commands 纯透传（不造插件子命令） ----------
{
  const ext = [
    { name: "auto", description: "pi-auto 开关：/auto on|off|status", source: "extension", sourceInfo: { path: "/p" } },
    { name: "foo", description: "foo cmd", source: "extension", sourceInfo: null },
    { name: "skill:review", description: "审代码", source: "skill", sourceInfo: null },
    { name: "my-template", description: null, source: "prompt", sourceInfo: null },
  ];
  check("parseExtensionCommand 无参 /auto", parseExtensionCommand("/auto", ext)?.name === "auto" && parseExtensionCommand("/auto", ext)?.args === "");
  check("parseExtensionCommand /auto on 保留参数", parseExtensionCommand("/auto on", ext)?.args === "on");
  check("parseExtensionCommand /foo bar baz 多 token 原样保留", parseExtensionCommand("/foo bar baz", ext)?.args === "bar baz");
  check("parseExtensionCommand 大小写/空白归一", parseExtensionCommand("  /AUTO off ", ext)?.name === "auto" && parseExtensionCommand("  /AUTO off ", ext)?.args === "off");
  check(
    "parseExtensionCommand 只认 source=extension（builtin/prompt/skill/未知/非斜杠 → null）",
    parseExtensionCommand("/model gpt/x", ext) === null &&
      parseExtensionCommand("/skill:review x", ext) === null &&
      parseExtensionCommand("/my-template", ext) === null &&
      parseExtensionCommand("/nope x", ext) === null &&
      parseExtensionCommand("hello /auto on", ext) === null,
  );
  checkWithBadSample(
    "坏样本：把扩展行 source 改成 skill 后必须不命中",
    (list) => parseExtensionCommand("/auto on", list)?.args === "on",
    ext,
    ext.map((c) => (c.name === "auto" ? { ...c, source: "skill" } : c)),
  );

  const merged = mergeCommands(ext);
  const builtinCount = builtinCommandRows().length;
  check(
    "mergeCommands：builtin 行在前 + get_commands 行原样返回（整行深等）",
    merged.length === builtinCount + ext.length &&
      merged.slice(0, builtinCount).every((c) => c.source === "builtin") &&
      ext.every((row, i) => JSON.stringify(merged[builtinCount + i]) === JSON.stringify(row)),
    JSON.stringify(merged.slice(builtinCount)),
  );
  const autoRow = merged.find((c) => c.name === "auto" && c.source === "extension");
  const fooRow = merged.find((c) => c.name === "foo" && c.source === "extension");
  const skillRow = merged.find((c) => c.name === "skill:review");
  check(
    "mergeCommands：不附加任何插件子命令（宿主未给则无 subcommands 字段）",
    autoRow && autoRow.subcommands === undefined && fooRow && fooRow.subcommands === undefined,
    JSON.stringify({ auto: autoRow, foo: fooRow }),
  );
  checkWithBadSample(
    "坏样本：若实现给 /auto 附加了 subcommands 必须判红",
    (out) => out.find((c) => c.name === "auto")?.subcommands === undefined,
    merged,
    merged.map((c) => (c.name === "auto" ? { ...c, subcommands: [{ value: "on" }] } : c)),
  );
  check(
    "mergeCommands：未受影响行（skill/prompt）形状原样",
    skillRow && JSON.stringify(skillRow) === JSON.stringify(ext[2]),
  );

  const hostRows = [
    { name: "auto", source: "extension", subcommands: [{ value: "custom", description: "来自宿主" }], additiveField: 42 },
  ];
  const hostMerged = mergeCommands(hostRows);
  const hostAuto = hostMerged.find((c) => c.name === "auto" && c.source === "extension");
  check(
    "mergeCommands：宿主行自带 subcommands 或其它 additive 字段原样保留、不覆盖",
    JSON.stringify(hostAuto) === JSON.stringify(hostRows[0]),
    JSON.stringify(hostAuto),
  );
  checkWithBadSample(
    "坏样本：若实现覆盖宿主 subcommands 必须判红",
    (out) => JSON.stringify(out.find((c) => c.name === "auto")?.subcommands) === JSON.stringify([{ value: "custom", description: "来自宿主" }]),
    hostMerged,
    hostMerged.map((c) => (c.name === "auto" ? { ...c, subcommands: [{ value: "on" }] } : c)),
  );

  const serverSrcNow = fs.readFileSync(path.resolve(import.meta.dirname, "../src/server.mjs"), "utf8");
  check(
    "server 路由接线：/command 走 parseExtensionCommand 且把 trimmed 整段文本作为 prompt.message 透传",
    /parseExtensionCommand\(/.test(serverSrcNow) &&
      /session\.command\("prompt", \{ message: trimmed \}/.test(serverSrcNow) &&
      /source: "extension"/.test(serverSrcNow),
  );
  check(
    "server listCommands 不再裁剪宿主行字段（subcommands 等 additive 字段可透传）",
    !/description: c\.description \?\? null/.test(serverSrcNow),
  );
  checkWithBadSample(
    "坏样本：server 去掉 parseExtensionCommand 调用必须不满足接线断言",
    (src) => /parseExtensionCommand\(/.test(src),
    serverSrcNow,
    serverSrcNow.replace("parseExtensionCommand(trimmed, commands)", "null"),
  );
}

// ---------- ⑨ 真 HTTP 路由夹具：/auto on → 扩展命令转发（不 spawn 真 pi；rpcOnce 用假 pi get_commands） ----------
{
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-native-slash-"));
  const fakePi = path.join(tmp, "fake-pi.mjs");
  fs.writeFileSync(
    fakePi,
    `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("--version")) { process.stdout.write("9.9.9\\n"); process.exit(0); }
const COMMANDS = [
  { name: "auto", description: "pi-auto 开关：/auto on|off|status", source: "extension", sourceInfo: { path: "/tmp/fake", source: "test", scope: "user", origin: "top-level" }, subcommands: [{ value: "on", description: "开启" }, { value: "off" }], hostAdditive: "kept" },
  { name: "foo", description: "foo cmd", source: "extension", sourceInfo: { path: "/tmp/fake", source: "test", scope: "user", origin: "top-level" } },
  { name: "skill:review", description: "审代码", source: "skill", sourceInfo: { path: "/tmp/fake", source: "test", scope: "user", origin: "top-level" } },
  { name: "my-template", description: null, source: "prompt", sourceInfo: null },
];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let rec;
  try { rec = JSON.parse(line); } catch { return; }
  let data = {};
  if (rec.type === "get_commands") data = { commands: COMMANDS };
  if (rec.type === "get_state") data = { sessionFile: null, sessionName: null, model: null, messageCount: 0, isStreaming: false };
  process.stdout.write(JSON.stringify({ type: "response", id: rec.id, command: rec.type, success: true, data }) + "\\n");
});
rl.on("close", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
  process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
  process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
  process.env.PI_HUB_PI_BIN = fakePi;
  process.env.PI_HUB_WEB = "off";
  delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
  for (const k of ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR", "PI_CODING_AGENT_SESSION_DIR"]) fs.mkdirSync(process.env[k], { recursive: true });
  const { createHubServer } = await import("../src/server.mjs");
  class FakeSession {
    constructor(opts) {
      this.id = opts.id;
      this.cwd = opts.cwd;
      this.name = opts.name ?? null;
      this.mode = "spawn";
      this.ready = true;
      this.closed = false;
      this.lastActivity = Date.now();
      this.firstUserText = null;
      this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
      this.ring = [];
      this.seq = 0;
      this.subscribers = new Set();
      this.calls = [];
    }
    async start() {}
    stop() { this.closed = true; this.onClose?.(); }
    touch() { this.lastActivity = Date.now(); }
    emit(event) { const ev = { seq: ++this.seq, ...event }; this.ring.push(ev); for (const sub of this.subscribers) sub(ev); return ev; }
    subscribe() { return () => {}; }
    activeToolEvents() { return []; }
    noteUserText(text) { const t = String(text ?? "").trim(); if (!t || this.firstUserText) return false; this.firstUserText = t; return true; }
    snapshot() {
      return {
        id: this.id, cwd: this.cwd, name: this.name, firstUserText: this.firstUserText, model: null,
        status: this.state.status, ready: true, isStreaming: false, isCompacting: false,
        sessionFile: null, pid: null, startedAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
      };
    }
    async command(type, payload = {}) {
      this.calls.push({ type, payload });
      if (type === "prompt") return { disposition: "handled" };
      if (type === "get_state") return { model: null, thinkingLevel: null, sessionName: null };
      if (type === "export_html") {
        fs.mkdirSync(path.dirname(payload.outputPath), { recursive: true });
        fs.writeFileSync(payload.outputPath, "<html>ok</html>");
        return { path: payload.outputPath };
      }
      return {};
    }
  }
  const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  hub.registry.createSession = (opts) => new FakeSession(opts);
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${hub.token}` };
  const api = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    const created = await api("POST", "/v1/sessions", { cwd: tmp });
    check("⑨ 夹具准备：POST /v1/sessions 建出假 live 会话", created.status === 201 && Boolean(created.body?.session?.id), JSON.stringify(created.body));
    const sid = created.body.session.id;
    const session = hub.registry.get(sid);
    const prompts = () => session.calls.filter((c) => c.type === "prompt").map((c) => c.payload.message);

    const autoOn = await api("POST", `/v1/sessions/${sid}/command`, { text: "/auto on" });
    check(
      "⑨ /auto on → 走 /command 且透传整段文本给 pi prompt（source=extension / handled）",
      autoOn.status === 200 &&
        autoOn.body?.ok === true &&
        autoOn.body.command === "auto" &&
        autoOn.body.source === "extension" &&
        autoOn.body.disposition === "handled" &&
        prompts().join("|") === "/auto on",
      JSON.stringify({ status: autoOn.status, body: autoOn.body, prompts: prompts() }),
    );
    check("⑨ 插件命令不当普通用户消息记账（noteUserText 未写）", session.firstUserText === null, String(session.firstUserText));

    const fooArgs = await api("POST", `/v1/sessions/${sid}/command`, { text: "/foo bar baz" });
    check(
      "⑨ /foo bar baz → 参数原样保留（多 token 不丢不改）",
      fooArgs.status === 200 && fooArgs.body?.command === "foo" && prompts().join("|") === "/auto on|/foo bar baz",
      JSON.stringify({ body: fooArgs.body, prompts: prompts() }),
    );
    const autoBare = await api("POST", `/v1/sessions/${sid}/command`, { text: "/auto" });
    check(
      "⑨ /auto 无参同样透传",
      autoBare.status === 200 && autoBare.body?.command === "auto" && prompts().join("|") === "/auto on|/foo bar baz|/auto",
      JSON.stringify({ body: autoBare.body, prompts: prompts() }),
    );

    const rawArgsText = '  /foo  on   "a b"  --x  ';
    const rawArgs = await api("POST", `/v1/sessions/${sid}/command`, { text: rawArgsText });
    check(
      "⑨ 扩展命令参数原文透传（多空格/引号/子命令不被改写，trimmed 整段交 pi prompt）",
      rawArgs.status === 200 &&
        rawArgs.body?.command === "foo" &&
        prompts().slice(-1)[0] === rawArgsText.trim(),
      JSON.stringify({ status: rawArgs.status, body: rawArgs.body, last: prompts().slice(-1)[0] }),
    );

    const unknown = await api("POST", `/v1/sessions/${sid}/command`, { text: "/nope x" });
    check("⑨ 未知 /nope x → 400 unknown_native_command（不误转发）", unknown.status === 400 && unknown.body?.error?.code === "unknown_native_command", JSON.stringify(unknown.body));
    const skill = await api("POST", `/v1/sessions/${sid}/command`, { text: "/skill:review x" });
    check("⑨ skill 行不是扩展命令 → 400 unknown_native_command", skill.status === 400 && skill.body?.error?.code === "unknown_native_command", JSON.stringify(skill.body));
    const promptRow = await api("POST", `/v1/sessions/${sid}/command`, { text: "/my-template x" });
    check("⑨ prompt 模板行不是扩展命令 → 400 unknown_native_command", promptRow.status === 400 && promptRow.body?.error?.code === "unknown_native_command", JSON.stringify(promptRow.body));
    const notSlash = await api("POST", `/v1/sessions/${sid}/command`, { text: "hello /auto on" });
    check("⑨ 不以 / 开头 → 400 invalid_command_text", notSlash.status === 400 && notSlash.body?.error?.code === "invalid_command_text", JSON.stringify(notSlash.body));
    const unsupported = await api("POST", `/v1/sessions/${sid}/command`, { text: "/login" });
    check(
      "⑨ builtin unsupported 不回归 → 400 unsupported_native_command + hint",
      unsupported.status === 400 &&
        unsupported.body?.error?.code === "unsupported_native_command" &&
        typeof unsupported.body?.error?.hint === "string" &&
        unsupported.body.error.hint.includes("pi 终端"),
      JSON.stringify(unsupported.body),
    );
    const before = prompts().length;
    const builtinName = await api("POST", `/v1/sessions/${sid}/command`, { text: "/name 新标题" });
    check(
      "⑨ builtin /name 仍走内置命令路径（不转发 pi prompt）",
      builtinName.status === 200 &&
        builtinName.body?.command === "name" &&
        builtinName.body?.name === "新标题" &&
        prompts().length === before &&
        session.calls.some((c) => c.type === "set_session_name" && c.payload.name === "新标题"),
      JSON.stringify(builtinName.body),
    );
    const promptsBeforeNew = prompts().length;
    const settingsRes = await api("POST", `/v1/sessions/${sid}/command`, { text: "/settings" });
    check(
      "⑨ builtin /settings 走内置命令路径（只读 hub 设置，不转发 pi prompt）",
      settingsRes.status === 200 &&
        settingsRes.body?.command === "settings" &&
        /maxLive=/.test(settingsRes.body?.message ?? "") &&
        /设置页/.test(settingsRes.body?.message ?? "") &&
        prompts().length === promptsBeforeNew,
      JSON.stringify(settingsRes.body),
    );
    const changelogRes = await api("POST", `/v1/sessions/${sid}/command`, { text: "/changelog" });
    check(
      "⑨ builtin /changelog 走内置命令路径（读本机 CHANGELOG，不转发 pi prompt）",
      changelogRes.status === 200 &&
        changelogRes.body?.command === "changelog" &&
        typeof changelogRes.body?.message === "string" &&
        prompts().length === promptsBeforeNew,
      JSON.stringify(changelogRes.body),
    );
    const shareResUnsupportedArgs = await api("POST", `/v1/sessions/${sid}/command`, { text: "/share x" });
    check(
      "⑨ builtin /share 带参 → 400 invalid_command_args（不转发 pi prompt）",
      shareResUnsupportedArgs.status === 400 &&
        shareResUnsupportedArgs.body?.error?.code === "invalid_command_args" &&
        prompts().length === promptsBeforeNew,
      JSON.stringify(shareResUnsupportedArgs.body),
    );
    const resumeMissing = await api("POST", `/v1/sessions/${sid}/command`, { text: "/resume no-such-session" });
    check(
      "⑨ builtin /resume 未知 id → 404 unknown_session（不转发 pi prompt）",
      resumeMissing.status === 404 &&
        resumeMissing.body?.error?.code === "unknown_session" &&
        prompts().length === promptsBeforeNew,
      JSON.stringify(resumeMissing.body),
    );
    const newRes = await api("POST", `/v1/sessions/${sid}/command`, { text: "/new" });
    check(
      "⑨ builtin /new → 200 回新会话快照（走 registry 新建，不转发 pi prompt）",
      newRes.status === 200 &&
        newRes.body?.command === "new" &&
        typeof newRes.body?.session?.id === "string" &&
        newRes.body.session.id !== sid &&
        prompts().length === promptsBeforeNew,
      JSON.stringify(newRes.body),
    );
    const createdId = newRes.body?.session?.id;
    const resumeHit = await api("POST", `/v1/sessions/${sid}/command`, { text: `/resume ${createdId}` });
    check(
      "⑨ builtin /resume <id> → 200 打开已有会话（不转发 pi prompt）",
      resumeHit.status === 200 &&
        resumeHit.body?.command === "resume" &&
        resumeHit.body?.session?.id === createdId &&
        prompts().length === promptsBeforeNew,
      JSON.stringify(resumeHit.body),
    );
    const shareRes = await api("POST", `/v1/sessions/${sid}/command`, { text: "/share" });
    check(
      "⑨ builtin /share → 200 复用导出生成文件回 path/size（不转发 pi prompt）",
      shareRes.status === 200 &&
        shareRes.body?.command === "share" &&
        typeof shareRes.body?.path === "string" &&
        shareRes.body.path.endsWith(".html") &&
        shareRes.body?.size > 0 &&
        prompts().length === promptsBeforeNew,
      JSON.stringify(shareRes.body),
    );
    const help = await api("POST", `/v1/sessions/missing/command`, { text: "/help" });
    check("⑨ builtin /help 不需要 live 会话（不回归）", help.status === 200 && help.body?.command === "help" && Array.isArray(help.body?.list), JSON.stringify(help.body));

    const cmds = await api("GET", "/v1/commands");
    const builtinFromCommands = (cmds.body?.commands ?? []).filter((c) => c.source === "builtin");
    check(
      "⑨ /help 列表与 GET /v1/commands 的 builtin 行完全同步",
      help.status === 200 &&
        Array.isArray(help.body?.list) &&
        JSON.stringify(help.body.list) === JSON.stringify(builtinFromCommands),
      JSON.stringify({ helpCount: help.body?.list?.length, commandsCount: builtinFromCommands.length }),
    );
    const autoRow = cmds.body?.commands?.find((c) => c.name === "auto");
    check(
      "⑨ GET /v1/commands → 宿主行自带 subcommands/additive 字段原样透传",
      cmds.status === 200 &&
        cmds.body.commands[0]?.source === "builtin" &&
        JSON.stringify(autoRow?.subcommands) === JSON.stringify([{ value: "on", description: "开启" }, { value: "off" }]) &&
        autoRow?.hostAdditive === "kept",
      JSON.stringify(autoRow),
    );
    const fooRow = cmds.body?.commands?.find((c) => c.name === "foo");
    check("⑨ GET /v1/commands → 宿主未给 subcommands 则不带字段（hub 不附加）", Boolean(fooRow) && fooRow.subcommands === undefined, JSON.stringify(fooRow));
    const templateRow = cmds.body?.commands?.find((c) => c.name === "my-template");
    check("⑨ GET /v1/commands → prompt 行原样透传（source/description/sourceInfo）", JSON.stringify(templateRow) === JSON.stringify({ name: "my-template", description: null, source: "prompt", sourceInfo: null }), JSON.stringify(templateRow));
  } finally {
    await hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`\n${failures === 0 ? "PASS" : "FAIL"} native-slash: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
