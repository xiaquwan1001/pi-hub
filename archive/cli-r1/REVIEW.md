VERDICT: BLOCK — gate/selftest/6 个单测/check 全绿且三条阴性控制（冷缓存不阻塞、三态退出码、无 TTY 拒绝批准）都过，但 CHANGELOG 段头写法让本批自己的发布说明在 `update --notes` 里彻底不可见，且 3 处新写的「start --port = 临时实例」文案与真实行为矛盾（装过单元后实测报启动失败）。

BLOCKING:
1. `CHANGELOG.md:9` 段头写成 `## [0.22.0] — 2026-12-09`，`src/changelog.mjs` 的 VERSION_HEAD_RE 不认前导 `[` ⇒ parseChangelog 只解析到 0.21.0；实测 `node bin/pi-hub.mjs update --notes` 打的是 0.21.0（mobile-r14 内容），`status` 的「本版更新」、`/v1/update` notes 同样缺失 — 本批发版说明在旗舰功能里不存在。修：把段头改成 `## v0.22.0 — 2026-12-09`（一行）。
2. `src/help-text.mjs:60` / `:89`、`README.md:88`、`web/tutorial.html:512` 都新写「start --port N = 临时实例，不碰 systemd 单元」；实现在 `src/cli-control.mjs:207-219`（startHub 只看 systemdState().usable，与 --port/--host 无关）。实测（假 systemctl 报 LoadState=loaded）：`start --port 6799` → 走 `systemctl --user start pi-hub`，再在 6799 上等 health 15 s → `启动失败（systemd）：hub 起来了但 /v1/health 没有应答`，exit 1。`install` 是本批推荐的第一步，故这是主路径。修（最小）：要么 start 在显式给 --port/--host 时走 detached，要么把 3 处文案改成「改端口用 install --port / hub.env」，并在有单元时显式报错而不是等 health 超时。
3. `src/cli/uninstall.mjs:42,60` `--dry-run` 未过滤 `--purge`：`uninstall --dry-run`（没给 --purge）仍打印「删除 …/hub.env（--purge）」。修：dry-run 分支里 `if (purge) for (const file of purgeFiles)`。
4. `src/cli/install.mjs:172,250`（`printTotpSecret`）在 `--dry-run` 下打印「已写 …/hub.env（0600）」，实际零落盘（同日 gate I3/我自己的临时 HOME 实测 find 无文件）。修：dry-run 分支把该句换成「--dry-run：未写入」。
5. `src/help-text.mjs` install 段写「不同则先打 diff 摘要再写」，`src/systemd-install.mjs:179-206` 的 writePlan 从不打 diff（实测覆盖安装只输出 `WROTE …`）。修：改文案或补一行 diff 摘要。

NON-BLOCKING:
1. `bin/pi-hub.mjs:74-79` `flag()` 在 flag 是最后一个 token 时返回 `undefined` 而非 fallback ⇒ `node bin/pi-hub.mjs status --port` 打出 `http://0.0.0.0:NaN`（伪地址）。修：`Number.isFinite(port)` 校验，非法就报错 exit 2。
2. `src/update-cache.mjs:206-209` + `isFresh:84`：冷缓存必 spawn 刷新，失败不写任何标记 ⇒ 断网/代理坏时每条命令都再 spawn 一个 ~13 s 的 node 子进程（本机实测 refresh 12.9 s），无退避。修：失败也落 `{checkedAt, npm:null, error}` 并让 isFresh 认它做冷却。
3. `src/cli-control.mjs`（未改，但本批新增 `--restart` 消费它）：`install --restart` 在有单元时只 `enable` 再 restartHub，`systemctl enable --now` 与 restart 的竞态未覆盖测试（test/install.mjs 全用假 systemctl，无真 systemd 集成）。
4. gate 缺口：PLAN §4.2 说「systemd/pi-hub.service 与渲染结果同源，gate 断言一致」，`gate.sh` 的 I1/I4 只查存在与无 `/usr/bin/env`；当前两份文件确实只差 3 行路径（人工核过），但无断言防漂移。
5. gate D3（`grep "^## \[0\.2"`）恰好奖励了 BLOCKING #1 的坏段头，且不校验 parseChangelog 能看见最新段 —— blocker 就是这么漏过的。修：D3 改成断言 `parseChangelog` 的 versions[0] 等于 package.json 版本。
6. `install --max-live reset` 只删 settings.json 的 maxLive，hub.env 里旧的 `PI_HUB_MAX_LIVE` 仍生效（LANE-install 待裁定 #2 仍未裁）—— 用户会看到「reset 了却没变」。需 L0 裁定一句。
7. `update --check` 取 npm 偶发 >8 s（实测一次 12.9 s 的 refresh 成功、LANE 见一次 exit 2）：`UPDATE_FETCH_TIMEOUT_MS` 是 update-check.mjs 常量，本批无权重设，脚本化调用需容忍 2。
8. `docs/AUTH.md:4` 仍以 internal 命令 `serve --host/--port` 讲监听（strings lane 自述待裁定 #1），与「-h 只教 10 条」口径不完全一致，属可选收敛。

EVIDENCE（我独立跑的退出码）: gate.sh --all=0（fails=0 skips=0）；gate.sh --selftest=0（注入 auth 后 A1 变红）；cli-serve=0 help-surface=0 update-cli=0 install=0 reach=0 web-model=0；npm run check=0（93/93）；-h=0、-v=0（打出 entry+node 路径）、`auth`=2；冷缓存 `status`（temp configDir+TTL=0，TTY 与非 TTY 各一次）=0.059 s / 0.077 s 且不打印假提示、不落文件、非 TTY 不 spawn；`update --check` 三态=0/1/0（注入 cache：npm=local→已是最新；npm 高→有新版 exit 1；github>npm→publishChainBroken=true 且 exit 0）；真机事实复现=已是最新 v0.21.0 + ⚠发布链告警(npm 0.17.6 / gh 0.21.0)，--json 字段齐；`update` 非 TTY 无 --yes=1（只打印不执行）、--yes=3（点名 PATH 上 fnv v26 的 v0.17.6）；`token` stdout 仅 32 字符令牌、提示只在 stderr（`2>/dev/null` / `1>/dev/null` 各一次）；`token --pair --approve 123456` 无 TTY=1 且未改数据；`install --dry-run` 临时 HOME 零落盘=0；真装（假 systemctl）hub.env=0600、保留用户注释/键、无重复键、unit 绝对 __NODE__/__ENTRY__、重跑 SKIP、无 sudo（`grep -rn sudo src bin systemd` 只有提示行）；`uninstall` 保 token/settings/devices/boot-sessions=0；`status --doctor` 有 pi=0、无 pi=1；refresh 写 cache=0600/目录 0700=0；`--port 6790 status` 解析正确。
限制：无法真实造网络失败（`unshare -n` 被禁），`--check` 的 exit 2 只由 test/update-cli.mjs 注入断言 + gate U6 的 SKIP 分支覆盖，未在真机复现。

独立重跑结论：与自报一致（gate --all=0 优于 cli/docs 自报的 lane=1 越界噪声；update/install/strings 完全一致）；但两份自报的「待裁定/跨 lane 发现」被我升级为阻塞项 —— LANE-update §待裁定#1（changelog 段头）与 LANE-install 的 dry-run 文案问题在当时就被记录却未修。

对 §5 已知缺陷的建议：本批修（但只修「说清楚」这一半）—— 给 start 加一条显式判定：单元 loaded 且 --port/--host 与 hub.env 值不同 → 直接说「有 systemd 单元，--port 不生效，请 install --port 或改 hub.env」并 exit 2，同时改掉 README:88 / help-text:60,89 / tutorial:336,512 的「临时实例」表述；完整的「真临时实例（force-detach）」另开 lane，它要动 cli-control.startHub 与 stop/pidfile 语义，不宜塞进本批。
