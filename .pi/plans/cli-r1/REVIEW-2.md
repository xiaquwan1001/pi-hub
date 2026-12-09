VERDICT: BLOCK — 9 条待验项里 8 条实测闭合、新判据 D3/I1 也能真红，但 BLOCK#5 只闭了 help：`README.md:212`（本批新写的同一句话）仍承诺「不同先打 diff 摘要再写」，实测覆盖安装只打 `WROTE`；一行文案即可转 PASS。

CLOSED:
1. ✅ BLOCK#1 `node -e parseChangelog` → `top=0.22.0 pkg=0.22.0`；`update --notes` 首段 `本版 v0.22.0 — 2026-12-09`（CHANGELOG.md:8 `## v0.22.0 — 2026-12-09`）。
2. ✅ BLOCK#2 假 systemctl(LoadState=loaded) + `PATH=… node bin/pi-hub.mjs start --port 6799` → `exit=2`，stderr `--port/--host 不生效 … install --port N`，`elapsed=0.030s`；三处文案已改（help-text.mjs:60-61、README.md:89-90、tutorial.html:336,513）。
3. ✅ BLOCK#3 临时 XDG + 假单元/hub.env：`uninstall --dry-run` 只列单元（无 hub.env 行），`--dry-run --purge` 才多出 `hub.env` 与 `update-cache.json`；两跑后 `find` 三文件仍在、`exit=0`。
4. ✅ BLOCK#4 临时 HOME：`install --totp --dry-run` 第 75 行 `--dry-run：未写入 …hub.env（真装时才写 0600）`，`find $T -type f` 为空，`exit=0`。
5. ⚠️ BLOCK#5 半闭合：`help-text.mjs:176` 已改「不同则覆盖并打印 WROTE」，实测连装两次 `SKIP(unchanged)`、改端口后 `WROTE` — 但 `README.md:212` 原文未改（见 NEW ISSUES 1）。
6. ✅ NB#6 `status --port`/`--port 0`/`--port abc`/`--port 70000` 全 `exit=2` 且输出 `grep -c NaN` = 0；`--port 6790` 打出 `http://0.0.0.0:6790`，`--port=6791` 内联式同效；`web --ttl 30m`、`install --max-live 5` 未被误伤。
7. ✅ NB#7 注入失败 fetchImpl → `checkVersions` 抛错且落盘 `npm=null, error=offline-test, mode=600`；冷却期 `cliUpdateNotice` `spawns=0`，TTL 过后 `spawns=1`；随后写成功缓存仍出 `有新版 v0.22.0 → v0.23.0`（无「成功一次后永久 null」）。
8. ✅ NB#8 临时 HOME 先 `install --max-live 5` 再 `install --max-live reset`：settings.json `{"someOther":"keep-me"}`（maxLive 没了、别的键留）、hub.env 去掉 `PI_HUB_MAX_LIVE` 且保留用户 `# 我自己的注释`/`PI_HUB_HOST`/`PI_HUB_ALLOW_SELF_UPDATE`，`grep -c PI_HUB_MAX_LIVE`=0，两行点名输出都有。
9. ✅ gate 新判据自证（/tmp 副本，真文件未动）：把首段改成 `## v0.99.0` → `FAIL D3 … fails=1 RESULT: FAIL`（exit 1）；删掉 `.in` 的 `TimeoutStopSec=15` → `FAIL I1 systemd/pi-hub.service.in 缺 TimeoutStopSec=15`（exit 1）。

NEW ISSUES:
1. P1（阻塞，一行修）`README.md:212`「不同先打 diff 摘要再写」与 `src/systemd-install.mjs:182-215` writePlan 不符（实测只打 `WROTE <path>`）——本批新增行，`git diff` 可见；改成「不同则覆盖并打印 WROTE」即可。
2. P1（流程，非代码）我**第一次** `gate.sh --all` = 1（4× `FAIL B0 越界：.github/workflows/ci.yml`）；`stat` 显示 `.github/workflows/ci.yml` 14:54:27、`.pi/plans/cli-r1/gate.sh` 14:54:36 在我这一轮中途被改（gate 把 ci.yml 加进 cli lane 白名单），重跑才 =0。ci.yml 内容本身正确（把 4 个新测试加进 CI），但评审期间改 gate 边界无记录，请 L0 确认归属。
3. P2 `restart --port 6799`（已装单元）仍是老症状：`FAIL health 15s fetch failed` / `exit=1`、耗时 15s —— BLOCK#2 的守卫只加在 `src/cli/start.mjs:15-23`，`src/cli/restart.mjs` 未加；文档已把「会直接报错」限定成 start，故不阻塞。
4. P2 `src/cli-control.mjs:9` 注释仍写「`--port` 显式给了端口 = 一定是「临时实例」模式（…不碰 systemd）」，与 start 新守卫相反；留着会让后续 lane 重新推错不变量。
5. P2 文档漂移/测试松：`web/tutorial.html:508` 示例写运行时输出「换端口：pi-hub start --port 6769」，而 `src/cli/serve.mjs:56` 现在打的是 `pi-hub serve --port N`；`test/cli-serve.mjs:262` 断言 `<10000ms`（实测 30ms），建议收紧到 `<3000ms`。

EVIDENCE（退出码）: gate --all=**1**（首跑，fails=4 全 B0 ci.yml）→ 重跑 **0**（fails=0 skips=0）；selftest=0；cli-serve=0 help-surface=0 update-cli=0 install=0 reach=0 web-model=0 update-check=0 changelog=0；check=0（93/93）；`-v`→`pi-hub 0.22.0`；`update --notes` 首行 0.22.0。补充实测：`uninstall --dry-run`=0（无/有 --purge 各一次）、`install --totp --dry-run`=0、`start --port`(loaded)=2/0.03s、`start --port 6798`(not-found)=0（证未装单元无假阳性）、`restart --port`(loaded)=1/15s、cooldown `update --check`=2/37ms、`update --check --json`=2（`npm:null`，无 error 字段，结构不变）。

与自报不一致处:
- LANE-fixes「BLOCK#5 已闭合」不成立：它是按 `help-text.mjs` 闭的，README 同一句新文案没改（我实测 WROTE 无 diff）。
- LANE-fixes「gate=0」在我首跑时为 1（ci.yml 越界），其自报时刻早于 ci.yml/gate.sh 的 14:54 修改，故不是谎报，但工作区在本轮被并发改动。
- 我自己的一处副作用需披露：`web --ttl 30m --print`（真实 HOME）起了 detached hub（pid 1803315，已 kill），写下 `~/.config/pi-hub/hub.log` 与 `interrupted.json`（sessions 为空，无害）；6768 上现跑的 pid 1834730 是 15:02 由 `systemd --user`(pid 2184) 拉起的真服务，非我启动、未动。
- 收尾：/tmp/gtree、/tmp/r2fake*、全部临时 HOME/configDir 已删，无遗留子进程。
