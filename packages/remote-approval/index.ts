// One extension root: Pi isolates modules between extensions. The provider and
// configure() must see the same instance of @pi-archimedes/core.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { configure } from "@pi-archimedes/core/bridge/channel";
import {
  createSudoExecTool, credentialCache, handleBashToolCall, loadSudoConfig, type SudoSpawner,
} from "@pi-archimedes/sudo";

export default function remoteApproval(pi: ExtensionAPI) {
  registerRemoteSudo(pi);
}

export function registerRemoteSudo(pi: ExtensionAPI, options?: { spawner: SudoSpawner }) {
  if (process.env.PI_HUB !== "1") return;
  // Preserve the provider's bash guard, even when this Hub spawn has no channel.
  pi.on("tool_call", handleBashToolCall);
  const socketPath = process.env.PI_HUB_APPROVAL_SOCKET;
  if (!socketPath || process.env.PI_SUBAGENT_SOCKET || loadSudoConfig().enabled === false) return;

  let active = false;
  let busy = false;
  pi.on("session_start", (_, ctx) => {
    credentialCache.clear();
    active = ctx.mode === "rpc";
    configure({ active, socketPath: active ? socketPath : undefined });
  });
  pi.on("session_shutdown", () => {
    active = false;
    configure({ active: false, socketPath: undefined });
    credentialCache.clear();
  });

  // Use the upstream tool unchanged for parsing, both prompts and execution.
  // No /sudo auth or reusable credential window in a remote session.
  const tool = createSudoExecTool(options);
  pi.registerTool({
    ...tool,
    description: "Request approval for a command and its reason. Use argv, not shell syntax or a leading sudo. Never ask for credentials in chat or run programs that read stdin.",
    async execute(id, params, signal, _update, ctx) {
      if (!active || ctx.mode !== "rpc" || busy || signal?.aborted) throw new Error("Remote approval unavailable");
      if (loadSudoConfig().confirmWhenCached !== true) throw new Error("Remote sudo requires archimedes.sudo.confirmWhenCached: true");
      busy = true;
      credentialCache.clear();
      try {
        return await tool.execute(id, params, signal, undefined, ctx);
      } finally {
        credentialCache.clear();
        busy = false;
      }
    },
  });
}
