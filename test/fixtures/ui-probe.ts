/**
 * 测试夹具：pi-hub 扩展 UI 桥（extension_ui_request）端到端验证用。
 *
 * 注册一个 `/probe` 扩展命令，命令里发 confirm 对话框 + notify，把**pi 侧真正拿到的答案**
 * 追加到 `process.env.UI_PROBE_OUT`。pi-hub 的 `test/ui-bridge.mjs` 用它证明：
 * hub 不再一律回 cancelled，而是把对话框转发给客户端、把客户端的回答原样送回 pi。
 *
 * 为什么不用 session_start：实测（2026-12-04，pi 1.8.0）在 `session_start` 里 await 对话框
 * 会让 `pi --mode rpc` **直接退出（exit 0）**，get_state 拿不到响应 —— 那是 pi 侧行为，
 * 不是 hub 能救的；命令/工具钩子里的对话框则完全正常（命令内对话框 → 回答 → 继续执行）。
 */
import fs from "node:fs";

/** @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi */
export default function (pi) {
  const record = (obj) => {
    try {
      const out = process.env.UI_PROBE_OUT;
      if (out) fs.appendFileSync(out, `${JSON.stringify(obj)}\n`);
    } catch {
      // 测试里失败就让断言超时，不要吞进 pi 日志
    }
  };

  pi.registerCommand("probe-timeout", {
    description: "pi-hub e2e: 发一个带 1s timeout 的 confirm，用来验证 hub 侧待答表过期",
    handler: async (_args, ctx) => {
      record({ kind: "timeout_start" });
      const confirmed = await ctx.ui.confirm("pi-hub e2e timeout", "这条不会有人回答", { timeout: 1000 });
      record({ kind: "timeout_confirm", confirmed: Boolean(confirmed) });
    },
  });

  pi.registerCommand("probe-editor", {
    description: "pi-hub e2e: 发一个带 prefill 的 editor，验证预填文本透传",
    handler: async (_args, ctx) => {
      const text = await ctx.ui.editor("编辑这段", "# 预填内容\n第二行");
      record({ kind: "editor", text: text ?? null });
    },
  });

  pi.registerCommand("probe", {
    description: "pi-hub e2e: 发一个 confirm 对话框并记录答案",
    handler: async (_args, ctx) => {
      record({ kind: "cmd_start" });
      const confirmed = await ctx.ui.confirm("pi-hub e2e", "允许这次测试吗？");
      record({ kind: "confirm", confirmed: Boolean(confirmed) });
      ctx.ui.notify(`probe: ${confirmed ? "allowed" : "denied"}`, "info");
      record({ kind: "notify_sent" });
      ctx.ui.setStatus("pi-hub-probe", "已完成");
      record({ kind: "cmd_end" });
    },
  });
}
