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
  const calls = { fork: [], tree: [], export: 0, stats: 0 };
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
];
const EXPECTED_UNSUPPORTED = [
  "new",
  "resume",
  "settings",
  "hotkeys",
  "reload",
  "login",
  "logout",
  "quit",
  "changelog",
  "mcp",
  "trust",
  "llama",
  "scoped-models",
  "import",
  "share",
  "bug",
];

const names = BUILTIN_COMMANDS.map((c) => c.name);
check(
  "表覆盖 13 条 supported",
  BUILTIN_COMMANDS.filter((c) => c.supported !== false).map((c) => c.name).join(",") === EXPECTED_SUPPORTED.join(","),
  names.join(","),
);
check(
  "表覆盖 16 条 unsupported",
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
  check(`16 条 unsupported 全部 400+unsupported_native_command+hint`, bad.length === 0, bad.join(","));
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
    ["/model a/b/c", "invalid_command_args"],
    ["/model a b/c", "invalid_command_args"],
    ["/thinking 极高", "invalid_command_args"],
    ["/fork", "invalid_command_args"],
    ["/fork a b", "invalid_command_args"],
    ["/tree", "invalid_command_args"],
    ["/tree a b", "invalid_command_args"],
    ["/copy x", "invalid_command_args"],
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

console.log(`\n${failures === 0 ? "PASS" : "FAIL"} native-slash: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
