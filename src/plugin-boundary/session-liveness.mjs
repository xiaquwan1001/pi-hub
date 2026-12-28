/** 通用进程内 provider 契约 → RPC 私有状态位；不加载插件，不读工作目录/任务文件。 */
const REGISTRY = Symbol.for("@agegr/pi-web/session-liveness/v1");
const STATUS_KEY = "pi-hub:session-liveness/v1";
const REFRESH_MS = 5_000;
export const BACKGROUND_LEASE_MS = 60_000;

/** 由 hub 自带扩展在 factory 阶段安装，早于任意 provider 的 session_start。 */
export function installSessionLiveness(pi) {
  if (process.env.PI_HUB !== "1" || globalThis[REGISTRY] != null) return;
  const providers = new Set();
  let sessionId, ui, timer;
  let held = false;

  function publish(force = false) {
    if (!ui) return;
    let active = false;
    for (const provider of providers) {
      try {
        if (provider.sessionId === sessionId && provider.isActive() === true) {
          active = true;
          break;
        }
      } catch { /* 异常 provider 不阻断其他来源，也不能永久占槽。 */ }
    }
    if (!active && !held && !force) return;
    // RPC 保序：Pi 先 await 扩展 agent_settled，再向宿主写同名事件。
    ui.setStatus(STATUS_KEY, (active ? "hold:" : "clear:") + sessionId);
    held = active;
  }

  function watch() {
    if (!ui || !providers.size || timer) return;
    timer = setInterval(publish, REFRESH_MS);
    timer.unref?.();
  }
  const registry = {
    version: 1,
    register(provider) {
      if (!provider || typeof provider.isActive !== "function" || !provider.sessionId) throw new TypeError("invalid session liveness provider");
      providers.add(provider);
      watch();
      publish();
      return () => {
        if (!providers.delete(provider)) return;
        if (!providers.size) {
          clearInterval(timer);
          timer = undefined;
        }
        publish();
      };
    },
  };
  globalThis[REGISTRY] = registry;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "rpc") return;
    sessionId = ctx.sessionManager.getSessionId();
    ui = ctx.ui;
    watch();
    publish();
  });
  // reload 后局部 held 已重置，但宿主可能仍有旧租约。最终判断必须显式覆盖它。
  pi.on("agent_settled", () => publish(true));
  pi.on("session_shutdown", () => {
    clearInterval(timer);
    providers.clear();
    ui = undefined;
    if (globalThis[REGISTRY] === registry) delete globalThis[REGISTRY];
  });
}

/** undefined = 普通 RPC，null = 私有但无效/串会话（吞掉）；只接受本子进程当前会话的显式位。 */
export function backgroundSignal(rec, id) {
  if (rec.type !== "extension_ui_request" || rec.method !== "setStatus" || rec.statusKey !== STATUS_KEY) return undefined;
  if (rec.statusText === "hold:" + id) return true;
  if (rec.statusText === "clear:" + id) return false;
  return null;
}
