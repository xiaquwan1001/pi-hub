// src/frozen.mjs —— maintenance-slim-r2 T5「运维/平台功能冻结」的唯一开关真源。
//
// 冻结 = 默认停用/拒绝业务路径，但保留代码与安全断言；只有显式把开关设成 1 才恢复旧行为
// （旧部署/回归测试用，不删能力、不静默降级安全守卫）。口径见 docs/maintenance-slim-r2/DECISIONS.md D8。
export const FROZEN_ENV = Object.freeze({
  hotupdate: "PI_HUB_ENABLE_FROZEN_HOTUPDATE",
  systemdInstall: "PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL",
});

export const FROZEN_REASON = Object.freeze({
  hotupdate: "blue/green 热更新已冻结（maintenance-slim-r2 T5）：默认停用；旧部署可显式设 PI_HUB_ENABLE_FROZEN_HOTUPDATE=1",
  systemdInstall: "systemd 用户单元安装/卸载与共享 user 服务操作已冻结（maintenance-slim-r2 T5）：改用手工 unit 模板；旧行为需显式设 PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL=1",
});

/** 某类冻结能力是否可用。
 *  - hotupdate：D32 恢复主动热更新，默认启用；只有显式 0/false/off 才停用（旧部署逃生门）。
 *  - systemdInstall：维持 T5 默认冻结（自动代管 systemd 是独立决定）；显式 1/true/on 才恢复。
 */
export function frozenEnabled(key, env = process.env) {
  const name = FROZEN_ENV[key];
  if (!name) return false;
  const raw = String(env?.[name] ?? "").trim().toLowerCase();
  if (key === "hotupdate") return !(raw === "0" || raw === "false" || raw === "off");
  return raw === "1" || raw === "true" || raw === "on";
}
