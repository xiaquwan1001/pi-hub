# LANE-fixes — cli-r1 BLOCK 修复

结论：REVIEW.md 的 5 条 BLOCKING + 5 条已裁定 NB 全部修完；gate --all=0、4 个单测=0、npm check=0、selftest=0。

## 逐条
1. `CHANGELOG.md:8` 段头 → `## v0.22.0 — 2026-12-09`，删「未发布」两行；`package.json:3` version 0.21.0→0.22.0（L0 裁定 A）。`update --notes` 首段已是 0.22.0。
2. `src/cli/start.mjs:15-23`：systemdState().usable 且显式 `--port/--host` → 三行人话 + exit 2（实测 33ms 返回，不等 15s）。文案同步 `src/help-text.mjs:34-35,60-62,89-91`、`README.md:88`、`web/tutorial.html:336-337,513`：装了单元 flag 不生效（直接报错），长期用 install --port / hub.env，未装才是临时实例。
3. `src/cli/uninstall.mjs:60`：`if (purge) for (const file of purgeFiles)`；dry-run 无 --purge 不再列 hub.env。
4. `src/cli/install.mjs:262`（printTotpSecret）dry-run 打「--dry-run：未写入 …/hub.env」，真装才说「已写」。
5. `src/help-text.mjs:176` install 幂等文案 → 「不同则覆盖并打印 WROTE」（不实现 diff）。
6. `bin/pi-hub.mjs:74-86` flag 缺值/下一 token 是 flag → fallback；`:132-154` 对外命令统一校验 `--port`（整数 1..65535，缺值/越界/NaN 均 exit 2，不打 NaN 伪地址）。放 bin 是因为 status/stop/web/token 等命令文件不在本 lane 可改清单内，行为等价且覆盖全部对外命令。
7. `src/update-cache.mjs:157-166` 刷新失败也写 `{checkedAt,local,npm:null,github:null,error}`；`:80-87` isFresh 认 npm:null 冷却（TTL 1h，env 可覆盖）；`:221-222` cliUpdateNotice 对 npm:null 返回 null。断网冷却期内 fetch/spawn 均 0。
8. `src/systemd-install.mjs:130` 新增 removeHubEnvKey；`src/cli/install.mjs:144-145,176,201-203` reset 同时删 settings.json 的 maxLive 与 hub.env 的 PI_HUB_MAX_LIVE，输出点名「hub.env 的 PI_HUB_MAX_LIVE 已删除（回到默认）」。
9. `docs/AUTH.md:5` 监听口径改为 `pi-hub install --host/--port` 写 hub.env/unit；serve 不再出现在监听描述。
10. `.pi/plans/cli-r1/gate.sh:302` D3 改真解析（parseChangelog[0].version === package.json.version）；`:240-248` I1 防漂：两份 unit 都必须含 TimeoutStopSec=15 / Restart=on-failure / EnvironmentFile= 且不得含 `/usr/bin/env pi-hub`。另把 package.json 加进 docs lane 边界（版本号属发版/文档链路）。

## 测试
`test/cli-serve.mjs` 新增假 systemctl(LoadState=loaded) → start --port exit 2 且含 install --port、<10s 返回；`test/help-surface.mjs` 新增 status --port 缺值/越界 exit 2 且无 NaN；`test/update-cli.mjs` 新增失败落盘 + 冷却期 fetch=0/spawn=0；`test/install.mjs` 新增 reset 删 hub.env 键 + 输出点名、uninstall dry-run 不列 --purge。

## 自验末行
gate=0；cli-serve=0 help-surface=0 update-cli=0 install=0；`update --notes` 首段 v0.22.0；`status --port` exit=2；`npm run --silent check` = 93/93 ok（check=0）；`-v` = pi-hub 0.22.0；gate --selftest=0。

## 未做 / 待裁定
- 未做：真 force-detach 临时实例、真 systemd 集成测试（NB3）、`update --check` 偶发 >8s（NB7）—— 均按任务排除。
- 待裁定：无（package.json 已按 L0 裁定 A 处理）。
