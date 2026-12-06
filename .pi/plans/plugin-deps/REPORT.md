# REPORT — lane P1：pi 插件依赖/参与面治理（重点会话锁） — 2026-12-06

## 结论（数字）

- 改动文件 **9** 个：`src/session-lock.mjs`、`src/server.mjs`、`bin/pi-hub.mjs`、`package.json`、
  `README.md`、`docs/PLUGIN-DEPS.md`(新)、`test/session-lock-compat.mjs`(新)、
  `test/lock-plugins.mjs`(新)、`.pi/plans/hub-gaps/gate.sh`。
- 新增断言 **9** 条：`session-lock-compat` 6（v1 / v0 / 缺版本 / 缺函数 / import 抛 / 仅 `./core` 导出）+ `lock-plugins` 3（断链/空目录/权限拒绝 × `/v1/plugins`、`/v1/extensions`、降级版本面）。
- **没有重启 hub**（安卓 lane 正在真机验证）。运行中的 hub 仍是旧代码：`liveSessions=2`，
  `/v1/health.unknownEvents=0`，`systemctl --user status` Active since 12:11:22（未变）。
  新字段要等下次 `systemctl --user restart pi-hub` 才在线上 hub 出现；本 REPORT 的 health 证据来自
  临时 `port:0` 实例（不碰线上 6768）。

## D1 台账

`docs/PLUGIN-DEPS.md`：`pi-session-lock` 的 8 个冻结符号逐个给 hub 使用点（`src/*.mjs:行`）
↔ 插件实现（`core.mjs:行`）↔ 降级实现（`session-lock-fallback.mjs:行`）；另列插件 9 个未使用能力、
宿主 8 个 `settings.packages` 插件、`extensions/` 3 项，每行都有「hub 是否依赖 + 依据」。

## D2 版本校验

`src/session-lock.mjs:99-107`：先验 `CORE_API_VERSION`（`SUPPORTED_CORE_API=1`，`:32`）再验
`REQUIRED` 7 函数（`:35`）；任何不匹配走 `degrade()` 打**一行** `console.error` 并降级。
`test/session-lock-compat.mjs` 用假 core 覆盖 6 场景；v0 场景先断言「假 core 7 个函数一个不少」，
证明**只靠旧的函数存在性检查会误判为 plugin**，版本闸门才是真正让它降级的那条。

红证（去掉版本闸门重跑测试副本）：

```
FAIL CORE_API_VERSION=0 ⇒ 显式降级 + 一行原因（函数齐也不许用）
FAIL 缺少 CORE_API_VERSION ⇒ 降级（不猜算法）
session-lock-compat: 4 pass, 2 fail   (exit=1)
```

## D3 版本上报

`/v1/health` 新增 `sessionLockInfo:{source,corePath,pluginVersion,coreApiVersion,supportedCoreApi,reason}`；
字符串字段 `sessionLock` 形状不变（网页/安卓/`probeRunningHub` 不受影响）。
`pi-hub doctor` 与 serve banner 各打 `version: plugin=<v> coreApi=<n>`；降级时 `plugin=null coreApi=null`
+ `reason`。实测（临时实例，非线上）：

```
plugin:   {"sessionLock":"plugin","sessionLockInfo":{"corePath":"/home/xuqianhui/pi-plugins/pi-session-lock/core.mjs","pluginVersion":"0.7.1","coreApiVersion":1,"supportedCoreApi":1,"reason":null}}
fallback: {"sessionLock":"fallback","sessionLockInfo":{"corePath":null,"pluginVersion":null,"coreApiVersion":null,"supportedCoreApi":1,"reason":"没有找到 pi-session-lock 的 core.mjs"}}
doctor:   version: plugin=0.7.1 coreApi=1 (hub supports 1)
doctor(降): version: plugin=null coreApi=null (hub supports 1)
serve banner(临时 6799): session lock: plugin (...) / session lock version: plugin=0.7.1 coreApi=1
serve banner(临时 6798, HOME 隔离): session lock: fallback / version: plugin=null coreApi=null / fallback reason: 没有找到 ...
```

（两个临时端口已用 `timeout` 收掉，`ss` 确认无残留监听；线上 6768 没动。）

## D4 依赖声明对齐 + 「没装也能跑」

- `package.json:42`：`pi-session-lock: ^0.3.1` → `^0.7.1`（本机 0.7.1，npm latest 0.7.1）。
- `npm ls --omit=dev` exit=0（optional 未装是 `UNMET OPTIONAL DEPENDENCY`，不是错误）；
  `npm pack --dry-run` 通过，包含 `docs/PLUGIN-DEPS.md`。
- `PI_HUB_SESSION_LOCK_CORE=/nonexistent bash gate.sh --lane server` = 0（坏 env 路径不会让 import 崩）。
  注意：本机有 `~/pi-plugins/pi-session-lock`，这个 env 只是候选表里的坏项，实际仍走 plugin。
  **真·没装插件**的运行证据是 `HOME=$(mktemp -d) node test/lock-plugins.mjs`（3/3 PASS，
  `/v1/health` 降级版本面正确）与 `HOME=$(mktemp -d) node test/lock-fallback.mjs`（7/7 PASS，
  跨进程互斥不降级）。没有真删/改名插件目录。

## D5 重构影响清单

`docs/PLUGIN-DEPS.md` §5：0.3.x→0.6.0 冻结 API→0.7.0 拆 follow/fork+孤儿锁→0.7.1 吸收 fork 重放，
每条给「hub 现状 → 影响 → 处置（已改/登记）」。其中登记了两个事实：
插件 README 声称「hub 0.7.0 起在 start()/rekey() 后释放启动窗口 claim」，但 hub 实际没有
（`src/pi-session.mjs:190` 认领后持到 `agent_settled`）——这一条与 E9 同源，见下。

## D6（= REMAINING E9「空闲 attach 是否该让锁」）决定：**本轮不做，已写明理由**

不做的是「轮询 `readYieldRequest` 主动让锁 + 改 attach 释放时机」。理由（`docs/PLUGIN-DEPS.md` §5 D6）：
1. hub 已按轮持锁（写前 `#ensureLock` `src/pi-session.mjs:142/384`，`agent_settled` 释放 `:283`），
   插件设想的「长驻空转持有者」窗口不存在；回合内让锁等于放弃单写者。
2. 剩余窗口是 attach/resume 后首轮前（`:190`）。插件 0.7 默认 `ask` 策略已把它变成
   「弹窗选 fork/只读跟随」（`extensions/session-lock.ts:10-16`），不再是不可恢复死锁。
3. 真要改必须同批改 3 处（`pi-session` 释放时机 + `test/lock-per-turn.mjs` 断言 +
   `/v1/sessions/:id/state` owner 口径）+ 桌面 TUI 对照；r7 只改一处把 gate 打红已撤回（`84fd858`）。
4. 登记了后续实现建议（get_state 返回且 `!isStreaming` 时释放；`rekey` 保持认领；
   **不要**在写命令 response 回调释放，pi 的 response 可能早于 `agent_settled`）。
`gate.sh --lane session`（含 `lock-per-turn` 5/5）保持绿，没有半红。

## D7 参与面健壮性

`test/lock-plugins.mjs`：假 agentDir 里造断链 symlink、symlink 环、空目录、`chmod 000` 目录、
settings 里不存在的包、显式 `-e` 断链；`/v1/plugins` 与 `/v1/extensions` 都 200，
坏条目只标 `exists:false`/`ok:false`，不 500。
红证：把 `src/server.mjs` 的 `safeStat` try/catch 去掉后跑测试副本 → 进程在文件系统错误上直接抛，
exit=1（说明这些断言真的在保护「不抛」）。

## gate 边界缺口（为什么改了 gate.sh）

`gate.sh` 的 A3 用「所有 lane 白名单并集」判越界，但原表没有 `session-lock.mjs` /
`docs/PLUGIN-DEPS.md` / 两个新测试 → 按 D4 跑 `--lane server` 必然红。按 supervisor 指示新增
`plugindeps` lane（`gate.sh:44`），并把两个新测试接进 `--lane plugindeps` 与 `--all`；
`--selftest` 新增第 4 条：把版本校验改成恒假 → `--lane plugindeps` 必红（已实测 OK）。

## gate 输出（原样摘要）

```
bash gate.sh --lane plugindeps  → fails=0 skips=0 RESULT: PASS
bash gate.sh --lane session     → fails=0 skips=0 RESULT: PASS（lock-per-turn 5/5）
PI_HUB_SESSION_LOCK_CORE=/nonexistent bash gate.sh --lane server → fails=0 skips=0 RESULT: PASS
bash gate.sh --selftest         → 4×SELFTEST OK / SELFTEST: OK
bash gate.sh --all              → fails=0 skips=0 RESULT: PASS（含 plugindeps 9 条新断言）
```

## 未解项 / 风险

- 线上 hub 还是旧代码（未重启），`/v1/health.sessionLockInfo` 要下次重启才可见。
- E9 的 attach 窗口仍未修（本轮明确不做，见上）；插件 README 与 hub 行为这一处不一致已登记。
- `npm ls` 里 optional 未装是 `UNMET OPTIONAL DEPENDENCY`（预期），不是 CI 错误。
- 未 commit / 未 `git add`（`git diff --cached` 空）。
