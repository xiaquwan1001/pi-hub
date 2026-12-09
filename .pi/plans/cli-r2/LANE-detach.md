# LANE detach — 契约 A：临时实例（force-detach）

结论：**PASS** —— 显式 `--port/--host` 现在真 detach（装了 systemd 单元也 0 次 systemctl），pidfile 按端口分离并兼容旧 `hub.json`。
gate 退出码：0（`bash .pi/plans/cli-r2/gate.sh --lane detach` → fails=0 skips=0 RESULT: PASS）

## 文件清单（绝对路径）
- /home/xuqianhui/pi-hub-suite/pi-hub/src/cli-control.mjs（pidFile/readPidFile/clearPidFile 按端口；startHub/stopHub/restartHub 的 forceDetach / pidfileOnly；statusSnapshot 按端口取 pidfile）
- /home/xuqianhui/pi-hub-suite/pi-hub/src/cli/start.mjs（删 exit 2 分支；输出「临时实例：不碰 systemd 单元（长期改端口用 `pi-hub install --port P`）」）
- /home/xuqianhui/pi-hub-suite/pi-hub/src/cli/stop.mjs（`--port` → 只走 pidfile；无 pidfile → exit 1 + 指路）
- /home/xuqianhui/pi-hub-suite/pi-hub/src/cli/restart.mjs（`--port/--host` → 只停+起该端口 detach 实例）
- /home/xuqianhui/pi-hub-suite/pi-hub/src/cli/serve.mjs（write/clearPidFile 传端口）
- /home/xuqianhui/pi-hub-suite/pi-hub/src/cli/web.mjs（只加一行注释：pidfile 由 serve 按端口写）
- /home/xuqianhui/pi-hub-suite/pi-hub/src/help-text.mjs（通用地址段 + start/stop/restart 三段文案）
- /home/xuqianhui/pi-hub-suite/pi-hub/README.md
- /home/xuqianhui/pi-hub-suite/pi-hub/web/tutorial.html
- /home/xuqianhui/pi-hub-suite/pi-hub/test/cli-serve.mjs（4c2 真 detach / 4c3 无 pidfile stop / 4c4 旧 hub.json 兼容；stop 幂等口径按新契约拆成两份）
- /home/xuqianhui/pi-hub-suite/pi-hub/test/help-surface.mjs（5c 临时实例文案口径）

## 自验末行
- `node test/cli-serve.mjs` → `cli-serve: OK`（exit 0）
- `node test/help-surface.mjs` → `help-surface: OK`（exit 0）
- `bash .pi/plans/cli-r2/gate.sh --lane detach` → `RESULT: PASS`（exit 0）
- `npm run --silent check` → `check-syntax: 93/93 files ok`（exit 0）
- 额外实测：`web --port P --print` 起的 serve 自己写了 `hub-P.json`，`stop --port P` 清掉且端口无应答（临时 config dir，已收尾；无残留进程）

## pidfile 命名与兼容规则
- 新：`CONFIG_DIR/hub-<port>.json`（0600，`{pid,port,host,startedAt}`），由 `serve` 在监听成功后写；`writePidFile` 用 `info.port` 定文件名。
- 读：先 `hub-<port>.json`；再回落 `CONFIG_DIR/hub.json`，**仅当** `hub.json.port === 目标 port` 才采用；不迁移、不删。
- 清：`clearPidFile(configDir, port)` 只 unlink `hub-<port>.json`，旧 `hub.json` 原样保留。
- `statusSnapshot` 的 pidfile 按目标端口读（status --port P 只看 P 的那份）。

## 契约 A 逐条
- 2.1 pidfile 按端口 + 旧文件兼容读：PASS
- 2.2 start `--port/--host` → 一律 detach（有单元也不调 systemctl）：PASS（测试断言假 systemctl 日志 0 行）
- 2.2 stop `--port` → 只走 pidfile；无 pidfile 不碰 systemd、exit 1 指路：PASS
- 2.2 restart `--port` → 只重启该端口 detach 实例（pidfile 缺失直接起，不 systemctl restart）：PASS
- 2.2 web spawn 的 serve 按端口写 pidfile：PASS（实测见上）
- 2.3 help/README/tutorial 文案统一：PASS（gate D3 绿）
- 测试：假 systemctl 0 次非探测调用 / `hub-P.json` / health 通 / 输出「临时实例」/ stop 不清 unit / 无 pidfile exit 1 / 旧 hub.json 单测（匹配采用、不匹配忽略、不迁移不删）/ 非 Linux 诚实 SKIP：PASS

## 待裁定 / 注意
1. **`stop --port` 不再幂等**：pidfile 清掉后再 `stop --port` 按契约 exit 1（无 pidfile）。原 `test/cli-serve.mjs` 的「stop 幂等」断言已改成「不带 --port 的 stop 幂等」+「`stop --port` 二次 → exit 1 指路」。若想让二次 `stop --port` 也 exit 0，需要改契约 A。
2. `smoke` lane 要碰 `src/cli-control.mjs`（`unitNameOf`）：本 lane 已落盘，可以并行接。
