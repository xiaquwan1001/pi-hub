// pi 内置斜杠命令（`/model`、`/compact`…）在网页/手机上的执行层。
//
// 为什么需要这一层：pi 的 `get_commands` 只返回扩展命令 / prompt 模板 / skill，
// builtin 不在其中，而 `docs/rpc-commands.md` 明确 builtin **不会**经 `prompt` 执行。
// 所以 `/compact 只保留结论` 以前会被当成普通消息发给模型（既不执行也不报错）。
//
// 单一真源：命令表就是 `BUILTIN_COMMANDS`（`GET /v1/commands` 与
// `POST /v1/sessions/:id/command` 都读它），行为口径见 `docs/slash-commands.md`。
import { basename } from "node:path";

/** 命令层自己的错误类型：server 的错误出口只认 `status` / `code` / `hint`，不依赖 HttpError。 */
export class NativeCommandError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalidArgs = (message) => new NativeCommandError(400, message, "invalid_command_args");

/**
 * `/compact` 的前置条件失败：pi 在上下文还不够长时回 `Nothing to compact`。
 * 这不是服务端错误（500），而是「现在没什么可压」的用户态回答 ⇒ 409 + `compact_unavailable` + 中文 hint。
 * 两条入口（`/compact` 端点、`/command` 分派）都必须经过这里，否则同一个失败会两头不一致。
 */
export function mapCompactFailure(err) {
  if (!/nothing to compact/i.test(String(err?.message ?? ""))) return err;
  const mapped = new NativeCommandError(409, "现在没有可压缩的上下文（pi 回：Nothing to compact）", "compact_unavailable");
  mapped.hint = "先发一条消息让上下文变长再压缩；对话很短时本来就不需要 /compact";
  return mapped;
}

/**
 * builtin 命令表（PLAN native-slash-r1 §1.1 逐条实现）。
 * - `supported:false` = 只能在 pi 终端里用（`hint` 是给用户看的中文说明）。
 * - `action` 只在服务端用；对外的命令表不带它。
 */
export const BUILTIN_COMMANDS = [
  {
    name: "model",
    usage: "/model [provider/model]",
    description: "切换模型；不带参数时显示当前模型与可选模型",
    supported: true,
    action: "model",
  },
  {
    name: "thinking",
    usage: "/thinking [level]",
    description: "设置推理强度；不带参数时显示当前档位与可选档位",
    supported: true,
    action: "thinking",
  },
  {
    name: "name",
    usage: "/name [name]",
    description: "设置会话名称；不带参数时显示当前名称",
    supported: true,
    action: "name",
  },
  {
    name: "compact",
    usage: "/compact [instructions]",
    description: "压缩上下文，可带自定义指令",
    supported: true,
    action: "compact",
  },
  {
    name: "fork",
    usage: "/fork <entryId>",
    description: "从指定用户消息分叉出新会话（不知道 entryId 请用界面上的分叉按钮）",
    supported: true,
    action: "fork",
  },
  {
    name: "tree",
    usage: "/tree <entryId>",
    description: "同会话原地换叶到指定 entry（user/custom_message 回到之前，其它回退到其后）",
    supported: true,
    action: "tree",
  },
  {
    name: "clone",
    usage: "/clone",
    description: "复制当前分支到一个新会话",
    supported: true,
    action: "clone",
  },
  {
    name: "export",
    usage: "/export",
    description: "导出当前会话为 HTML（不收参数）",
    supported: true,
    action: "export",
  },
  {
    name: "copy",
    usage: "/copy",
    description: "复制最后一条回答",
    supported: true,
    action: "copy",
  },
  {
    name: "session",
    usage: "/session",
    description: "显示当前会话统计",
    supported: true,
    action: "session",
  },
  {
    name: "clear",
    usage: "/clear",
    description: "清空排队中的消息",
    supported: true,
    action: "clear",
  },
  {
    name: "abort",
    usage: "/abort",
    description: "中止当前生成",
    supported: true,
    action: "abort",
  },
  {
    name: "help",
    usage: "/help",
    description: "列出内置命令",
    supported: true,
    action: "help",
  },
  {
    name: "new",
    usage: "/new",
    description: "在当前工作区新建一个会话",
    supported: true,
    action: "new",
  },
  {
    name: "resume",
    usage: "/resume <sessionId>",
    description: "恢复/打开指定会话（不知道 id 时用会话列表）",
    supported: true,
    action: "resume",
  },
  {
    name: "settings",
    usage: "/settings",
    description: "显示当前 hub 设置（只读；修改请用设置页）",
    supported: true,
    action: "settings",
  },
  {
    name: "changelog",
    usage: "/changelog",
    description: "查看最近更新内容",
    supported: true,
    action: "changelog",
  },
  {
    name: "share",
    usage: "/share",
    description: "导出当前会话为可分享文件（下载后转发/分享，无云端链接）",
    supported: true,
    action: "share",
  },

  // ---- 只能在 pi 终端里执行或 hub 无对应能力（不许静默当成普通消息）----
  { name: "hotkeys", usage: "/hotkeys", description: "查看快捷键", supported: false, hint: "只在 pi 终端可用（键盘快捷键）" },
  {
    name: "reload",
    usage: "/reload",
    description: "重载扩展 / 模板 / 主题等资源",
    supported: false,
    hint: "只在 pi 终端可用（需要在电脑上重载资源）",
  },
  { name: "login", usage: "/login [provider]", description: "登录服务商", supported: false, hint: "只在 pi 终端可用（请在电脑上执行 /login）" },
  { name: "logout", usage: "/logout", description: "登出服务商", supported: false, hint: "只在 pi 终端可用（请在电脑上执行 /logout）" },
  { name: "quit", usage: "/quit", description: "退出 pi", supported: false, hint: "只在 pi 终端可用（关掉电脑上的 pi 即可）" },
  { name: "mcp", usage: "/mcp", description: "管理 MCP 服务端", supported: false, hint: "只在 pi 终端可用（MCP 服务端管理）" },
  { name: "trust", usage: "/trust", description: "保存项目信任决策", supported: false, hint: "只在 pi 终端可用（项目信任决策）" },
  { name: "llama", usage: "/llama", description: "管理 llama.cpp 路由上的模型", supported: false, hint: "只在 pi 终端可用（llama.cpp 路由管理）" },
  {
    name: "scoped-models",
    usage: "/scoped-models",
    description: "配置交互循环使用的模型",
    supported: false,
    hint: "只在 pi 终端可用（交互循环的模型范围）",
  },
  {
    name: "import",
    usage: "/import <path>",
    description: "导入 JSONL 会话",
    supported: false,
    hint: "只在 pi 终端可用（导入 JSONL 会话；可先用桌面 pi 导入后再从会话列表打开）",
  },
  {
    name: "bug",
    usage: "/bug [description]",
    description: "准备私有 bug 报告",
    supported: false,
    hint: "只在 pi 终端可用（生成私有 bug 报告）",
  },
];

/** `GET /v1/commands` 里的 builtin 行（现有扩展项的字段一个都不动，只往数组前面加）。 */
export function builtinCommandRows() {
  return BUILTIN_COMMANDS.map((c) => ({
    name: c.name,
    aliases: c.aliases ?? [],
    usage: c.usage,
    description: c.description,
    source: "builtin",
    supported: c.supported !== false,
    hint: c.hint ?? null,
  }));
}

/** 命令名归一：去前导 `/`、小写。 */
function commandNameKey(name) {
  return String(name ?? "").replace(/^\/+/, "").toLowerCase();
}

/**
 * 合并 builtin 与 `get_commands` 结果（`GET /v1/commands` 唯一入口）。
 * builtin 在前：客户端候选列表按服务端顺序展示，内置命令应当优先出现。
 * `get_commands` 行原样透传：不附加、不覆盖、不改写任何插件行字段（含宿主自带的
 * `subcommands` 或其它 additive 字段）；hub 不维护任何插件子命令表。
 */
export function mergeCommands(extensionCommands = []) {
  const extensions = Array.isArray(extensionCommands) ? extensionCommands : [];
  return [...builtinCommandRows(), ...extensions];
}

/**
 * 文本 → `{name, args, cmd}`；只认 `get_commands` 里 `source === "extension"` 的插件命令。
 * builtin / prompt 模板 / skill / 未知 `/xxx` 一律 null（它们不走插件命令转发通道）。
 */
export function parseExtensionCommand(text, commands = []) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) return null;
  const tokens = trimmed.split(/\s+/);
  const name = commandNameKey(tokens[0]);
  if (!name) return null;
  const cmd = (Array.isArray(commands) ? commands : []).find(
    (c) => c && typeof c === "object" && c.source === "extension" && commandNameKey(c.name) === name,
  );
  if (!cmd) return null;
  return { name: commandNameKey(cmd.name), args: tokens.slice(1).join(" "), cmd };
}

/** 文本 → `{name, args, cmd}`；不是 `/builtin` 就 null（扩展命令/普通文本一律返回 null）。 */
export function parseNativeSlash(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) return null;
  const tokens = trimmed.split(/\s+/);
  const name = tokens[0].slice(1).toLowerCase();
  if (!name) return null;
  const cmd = BUILTIN_COMMANDS.find(
    (c) => c.name === name || (Array.isArray(c.aliases) && c.aliases.includes(name)),
  );
  if (!cmd) return null;
  return { name: cmd.name, args: tokens.slice(1).join(" "), cmd };
}

/**
 * 解析 + 校验（错误码是对外契约的一部分）：
 * - 不以 `/` 开头 → invalid_command_text
 * - 不在 builtin 表 → unknown_native_command（扩展命令请走普通消息）
 * - supported:false → unsupported_native_command（带 hint）
 */
export function checkNativeCommand(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) {
    throw new NativeCommandError(400, "命令文本必须以 / 开头", "invalid_command_text");
  }
  const parsed = parseNativeSlash(trimmed);
  if (!parsed) {
    const typed = trimmed.split(/\s+/)[0];
    const err = new NativeCommandError(400, `未知内置命令 ${typed}`, "unknown_native_command");
    err.hint = "扩展命令 / prompt 模板 / skill 请直接用普通消息发送";
    throw err;
  }
  if (parsed.cmd.supported === false) {
    const err = new NativeCommandError(400, `内置命令 /${parsed.name} 不能在网页/手机上执行`, "unsupported_native_command");
    err.hint = parsed.cmd.hint;
    throw err;
  }
  return parsed;
}

/** `{provider}/{id}`：pi 的 model 对象、别名串、null 都归一成同一种写法。 */
function modelAlias(model) {
  if (!model) return null;
  if (typeof model === "string") return model;
  if (model.provider && model.id) return `${model.provider}/${model.id}`;
  return model.id ?? null;
}

/** `/model`：有参切模型，无参只读列出当前 + 可选（绝不因为「看一眼」而改会话）。 */
async function runModel(session, args) {
  if (!args) {
    const [state, available] = await Promise.all([
      session.command("get_state").catch(() => null),
      session.command("get_available_models").catch(() => null),
    ]);
    const current = modelAlias(state?.model);
    const list = (available?.models ?? []).map(modelAlias).filter(Boolean);
    return {
      ok: true,
      command: "model",
      current,
      list,
      message: current ? `当前模型 ${current}` : "当前会话还没选模型",
    };
  }
  if (/\s/.test(args)) throw invalidArgs("/model 只接受一个 provider/model 参数");
  const [provider, ...parts] = args.split("/");
  if (!provider || !parts.length || parts.some((part) => !part)) throw invalidArgs("/model 的格式是 provider/model");
  const modelId = parts.join("/");
  const data = await session.command("set_model", { provider, modelId }).catch((err) => {
    throw invalidArgs(`切换模型失败：${err.message}`);
  });
  const model = modelAlias(data) ?? `${provider}/${modelId}`;
  return { ok: true, command: "model", model, message: `已切换到 ${model}` };
}

/** `/thinking`：有参先按 `get_available_thinking_levels` 校验，再 `set_thinking_level`。 */
async function runThinking(session, args) {
  if (!args) {
    const [state, available] = await Promise.all([
      session.command("get_state").catch(() => null),
      session.command("get_available_thinking_levels").catch(() => null),
    ]);
    const level = state?.thinkingLevel ?? null;
    const levels = available?.levels ?? [];
    return {
      ok: true,
      command: "thinking",
      level,
      levels,
      message: level ? `当前推理强度 ${level}（可用：${levels.join("/") || "未知"}）` : "还没读到推理强度",
    };
  }
  if (/\s/.test(args)) throw invalidArgs("/thinking 只接受一个档位参数");
  const available = await session.command("get_available_thinking_levels").catch(() => null);
  const levels = available?.levels ?? [];
  if (levels.length && !levels.includes(args)) {
    throw invalidArgs(`不支持的推理强度 ${args}（可用：${levels.join("/")}）`);
  }
  await session.command("set_thinking_level", { level: args });
  return { ok: true, command: "thinking", level: args, message: `推理强度已设为 ${args}` };
}

/** `/name`：有参改名，无参读 `get_state.sessionName`。 */
async function runName(session, args) {
  if (!args) {
    const state = await session.command("get_state");
    const name = state?.sessionName ?? null;
    return { ok: true, command: "name", name, message: name ? `当前名称 ${name}` : "当前会话还没有名称" };
  }
  await session.command("set_session_name", { name: args });
  return { ok: true, command: "name", name: args, message: `会话名称已设为 ${args}` };
}

/** `/compact`：自定义指令走 pi 的 `customInstructions` 字段（docs/rpc-commands.md）。 */
async function runCompact(session, args) {
  let data;
  try {
    data = await session.command("compact", args ? { customInstructions: args } : {});
  } catch (err) {
    throw mapCompactFailure(err);
  }
  const before = data?.tokensBefore;
  const after = data?.estimatedTokensAfter;
  const message =
    Number.isFinite(before) && Number.isFinite(after)
      ? `已压缩上下文（${before} → ${after} tokens）`
      : "已压缩上下文";
  return { ok: true, command: "compact", message };
}

/**
 * `/tree <entryId>`：同会话原地换叶到会话树里任意存在的 entry（user/custom_message 回到之前，
 * 其它 entry 回退到其后；不新建会话、不换 id）。
 *
 * pi RPC 没有 `navigate_tree`，所以真正的换叶由 hub 自带的扩展命令 `/hub-rewind <entryId>` 完成
 * （`extensions/hub-tree.js` → `ctx.navigateTree(id,{summarize:false})`）。本函数只做参数校验 +
 * 把 `hooks.tree({entryId})` 的校验/复核结果规整成对外形状（`landing/unchanged/warnings` 只增透传）：
 * - 无参/多参 ⇒ 400 `invalid_command_args`；
 * - `hooks.tree` 缺失（老调用方/未注入）⇒ 409 `unsupported_native_command` + hint（诚实降级）。
 */
async function runTree(_session, args, hooks) {
  if (!args) throw invalidArgs("/tree 需要 <entryId>；不知道 entryId 时请用界面上的回滚/编辑");
  if (/\s/.test(args)) throw invalidArgs("/tree 只接受一个 entryId");
  if (typeof hooks.tree !== "function") {
    const err = new NativeCommandError(409, "服务端没有加载会话树扩展（/tree 不可用）", "unsupported_native_command");
    err.hint = "启动 pi 时需加载 hub-tree 扩展（PI_HUB_EXTENSIONS=off 时不加载扩展）；显式新建分支请用 /fork <entryId>";
    throw err;
  }
  const data = await hooks.tree({ entryId: args });
  return {
    ok: true,
    command: "tree",
    entryId: data?.entryId ?? args,
    text: data?.text ?? null,
    leafId: data?.leafId ?? null,
    ...(data?.landing ? { landing: data.landing } : {}),
    ...(data?.unchanged === true ? { unchanged: true } : {}),
    ...(Array.isArray(data?.warnings) ? { warnings: data.warnings } : {}),
    message: data?.message ?? "已回到该消息之前（同会话原地换叶）",
  };
}

/** `/session` 的摘要行（客户端 toast / 横幅只显示这一行）。 */
function statsSummary(stats) {
  const parts = [];
  if (Number.isFinite(stats?.userMessages)) parts.push(`用户 ${stats.userMessages}`);
  if (Number.isFinite(stats?.assistantMessages)) parts.push(`回答 ${stats.assistantMessages}`);
  if (Number.isFinite(stats?.toolCalls)) parts.push(`工具 ${stats.toolCalls}`);
  const pct = stats?.contextUsage?.percent;
  if (Number.isFinite(pct)) parts.push(`上下文 ${Math.round(pct)}%`);
  return parts.length ? `会话统计：${parts.join(" · ")}` : "会话统计已更新";
}

/**
 * 执行一条 builtin 命令。
 *
 * `hooks` 由 server 注入（`fork` / `tree` / `export` / `stats`）：fork 要重挂 registry、tree 要经
 * pi 扩展命令原地换叶并复核 leafId、export 要写 `UPLOAD_DIR`、stats 要读会话文件，这些都属于
 * server，不搬进本模块；单测里换成假实现即可。
 */
export async function runNativeCommand({ session, text, hooks = {} }) {
  const { name, args, cmd } = checkNativeCommand(text);

  switch (cmd.action) {
    case "help":
      return { ok: true, command: "help", list: builtinCommandRows() };

    case "model":
      return runModel(session, args);

    case "thinking":
      return runThinking(session, args);

    case "name":
      return runName(session, args);

    case "compact":
      return runCompact(session, args);

    case "fork": {
      if (!args) throw invalidArgs("/fork 需要 <entryId>；不知道 entryId 时请用界面上的分叉按钮");
      if (/\s/.test(args)) throw invalidArgs("/fork 只接受一个 entryId");
      const data = await hooks.fork({ entryId: args });
      if (data?.cancelled) return { ok: true, command: "fork", message: "已取消分叉" };
      return { ok: true, command: "fork", session: data?.session ?? null, text: data?.text ?? null, message: "已分叉到新会话" };
    }

    case "tree":
      return runTree(session, args, hooks);

    case "clone": {
      if (args) throw invalidArgs("/clone 不接受参数");
      const data = await hooks.fork({ clone: true });
      if (data?.cancelled) return { ok: true, command: "clone", message: "已取消复制" };
      return { ok: true, command: "clone", session: data?.session ?? null, message: "已从当前分支新建会话" };
    }

    case "export": {
      if (args) throw invalidArgs("/export 不接受参数");
      const data = await hooks.export();
      return {
        ok: true,
        command: "export",
        path: data?.path ?? null,
        size: data?.size ?? 0,
        message: `已导出 ${basename(data?.path ?? "session.html")}`,
      };
    }

    case "copy": {
      if (args) throw invalidArgs("/copy 不接受参数");
      const data = await session.command("get_last_assistant_text");
      const textOut = data?.text ?? null;
      return {
        ok: true,
        command: "copy",
        text: textOut,
        message: textOut ? "已复制最后一条回答" : "还没有可复制的回答",
      };
    }

    case "session": {
      if (args) throw invalidArgs("/session 不接受参数");
      const stats = await hooks.stats();
      return { ok: true, command: "session", stats, message: statsSummary(stats) };
    }

    case "clear": {
      if (args) throw invalidArgs("/clear 不接受参数");
      const data = await session.command("clear_queue");
      const steering = data?.steering ?? [];
      const followUp = data?.followUp ?? [];
      const removed = steering.length + followUp.length;
      return {
        ok: true,
        command: "clear",
        steering,
        followUp,
        removed,
        message: removed ? `已清空 ${removed} 条排队消息` : "没有排队中的消息",
      };
    }

    case "abort": {
      if (args) throw invalidArgs("/abort 不接受参数");
      await session.command("abort", {});
      return { ok: true, command: "abort", message: "已发送停止" };
    }

    case "new": {
      if (args) throw invalidArgs("/new 不接受参数");
      if (typeof hooks.newSession !== "function") {
        const err = new NativeCommandError(409, "服务端没有提供新建会话能力（/new 不可用）", "unsupported_native_command");
        err.hint = "请用界面上的「新建会话」";
        throw err;
      }
      const data = await hooks.newSession();
      return { ok: true, command: "new", session: data?.session ?? null, message: data?.message ?? "已新建会话" };
    }

    case "resume": {
      if (!args) throw invalidArgs("/resume 需要 <sessionId>；不知道 id 时请在会话列表里选择要恢复的会话");
      if (/\s/.test(args)) throw invalidArgs("/resume 只接受一个 sessionId");
      if (typeof hooks.resume !== "function") {
        const err = new NativeCommandError(409, "服务端没有提供恢复会话能力（/resume 不可用）", "unsupported_native_command");
        err.hint = "请在会话列表里打开要恢复的会话";
        throw err;
      }
      const data = await hooks.resume({ sessionId: args });
      if (data?.cancelled) return { ok: true, command: "resume", message: "已取消恢复" };
      return {
        ok: true,
        command: "resume",
        session: data?.session ?? null,
        message: data?.message ?? `已打开会话 ${args}`,
      };
    }

    case "settings": {
      if (args) throw invalidArgs("/settings 不接受参数；修改设置请用网页/手机的设置页");
      if (typeof hooks.settings !== "function") {
        const err = new NativeCommandError(409, "服务端没有提供设置读取能力（/settings 不可用）", "unsupported_native_command");
        err.hint = "用网页/手机的设置页";
        throw err;
      }
      const data = await hooks.settings();
      const maxLive = data?.settings?.maxLive;
      const effective = data?.effective;
      const maxLiveText = maxLive === null || maxLive === undefined ? "未单独设置" : String(maxLive);
      const effectiveText = effective ? `，生效值 ${effective.value}（来源 ${effective.source}）` : "";
      return {
        ok: true,
        command: "settings",
        message: `当前 hub 设置：maxLive=${maxLiveText}${effectiveText}；修改请用网页/手机的设置页`,
      };
    }

    case "changelog": {
      if (args) throw invalidArgs("/changelog 不接受参数");
      if (typeof hooks.changelog !== "function") {
        const err = new NativeCommandError(409, "服务端没有提供更新内容能力（/changelog 不可用）", "unsupported_native_command");
        err.hint = "在网页/手机的「关于」里查看更新内容";
        throw err;
      }
      const entries = await hooks.changelog();
      const rows = Array.isArray(entries) ? entries.slice(0, 3) : [];
      if (!rows.length) return { ok: true, command: "changelog", message: "还没有可显示的更新内容" };
      const lines = rows.map((entry) => {
        const version = entry?.version ? `v${entry.version}` : "未命名版本";
        const title = entry?.title ? ` ${entry.title}` : "";
        const items = Array.isArray(entry?.items)
          ? entry.items
              .slice(0, 3)
              .map((item) => {
                const text = String(item ?? "").trim();
                return text.length > 80 ? `${text.slice(0, 79)}…` : text;
              })
              .filter(Boolean)
              .join("；")
          : "";
        return items ? `${version}${title}：${items}` : `${version}${title}`;
      });
      return {
        ok: true,
        command: "changelog",
        message: `最近更新：${lines.join(" | ")}；完整内容见网页/手机「关于」`,
      };
    }

    case "share": {
      if (args) throw invalidArgs("/share 不接受参数");
      if (typeof hooks.export !== "function") {
        const err = new NativeCommandError(409, "服务端没有提供导出能力（/share 不可用）", "unsupported_native_command");
        err.hint = "用导出/分享（会话菜单里的「分享」）";
        throw err;
      }
      const data = await hooks.export();
      const name = basename(data?.path ?? "session.html");
      return {
        ok: true,
        command: "share",
        path: data?.path ?? null,
        size: data?.size ?? 0,
        message: `已生成可分享文件 ${name}，下载后即可转发/分享`,
      };
    }

    default:
      throw new NativeCommandError(500, `命令 ${name} 没有实现`, "native_command_not_implemented");
  }
}
