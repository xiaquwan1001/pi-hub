import { installSessionLiveness } from "../src/plugin-boundary/session-liveness.mjs";

/**
 * pi-hub 自带 RPC 扩展：接入宿主保活并注册 `/hub-rewind <entryId>`。
 *
 * 为什么需要它：pi RPC 没有 `navigate_tree` 命令，但 pi 1.10 给扩展命令上下文绑了
 * `ctx.navigateTree(targetId, options)`（docs/extensions.md）。hub 的 `/tree <entryId>` 走
 * 「prompt 一条扩展 slash 命令」的通道（与 `/subagents-steer` 同源），在**同一个会话文件**里
 * 移动 leaf：不新建会话、不换 session id/文件/目录、不写血缘。
 *
 * 换叶命令只做一件事：把参数 entryId 原样交给 `ctx.navigateTree(..., { summarize: false })`
 * （不生成分支摘要、不追加 label，避免换叶本身往会话文件里写新条目）。
 * 落点语义由 pi 的 `resolveTreeNavigationTarget` 决定：user 消息 / custom_message 落到其 parentId
 * （回到这条之前），其它任何 entry 落到 entry 自身（继续于其后）。
 * 锚点校验 / leafId 复核 / 错误码都在 hub 服务端（`src/server.mjs` 的 `/command` tree hook）。
 *
 * @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi
 */
export default function (pi) {
  installSessionLiveness(pi);
  pi.registerCommand("hub-rewind", {
    description: "pi-hub: 同会话原地换叶到指定条目（user/custom_message 之前，其它之后；供 /tree <entryId> 调用）",
    handler: async (args, ctx) => {
      const entryId = String(args ?? "").trim();
      if (!entryId) {
        ctx.ui.notify("hub-rewind: 缺少 entryId", "error");
        return;
      }
      await ctx.navigateTree(entryId, { summarize: false });
    },
  });
}
